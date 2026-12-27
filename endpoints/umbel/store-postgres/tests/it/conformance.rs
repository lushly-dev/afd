//! Conformance suite v5 (`#4543`, phase 6 section 3.3, step 4f `#3311`, step 9 `#3317`, D235)
//! against real PostgreSQL (separate content and keyring clusters), SoftHSM (`Pkcs11KeyService`),
//! and the production [`PgDocumentStore`], [`PgGraphStore`], [`PgIndex`], [`PgMemoryStore`],
//! [`PgSpaceAdmin`], and [`PgStateStores`] implementations.
//!
//! Runs `run_suite` + `Report::assert_certified` as the runtime role across all 38 conformance
//! groups (30 space groups + 8 `state_*` groups = 268 cases, 0 failures, 0 skips — including
//! `concurrency`, `durability`, `instances`, `crash`, `rotation`, `exactness`, `memory_exactness`,
//! `memory_erase`, the four record-lane groups `lane`, `standing`, `matching`, `quota`, and all
//! eight `state_*` groups), and signs the `certification.v1.json` report at `Full` scope under
//! the keyring's `attest` key.
//!
//! Plus focused PostgreSQL integration tests covering the 60-second host-side sorted-id cache,
//! held documents, `forget_record_history` fresh-DataKey re-sealing, graph-origin access sync on
//! document access change and deletion, `show` sizes and cross-epoch endpoint filtering,
//! `check` tamper detection (revived/rolled-back/withheld rows), import integrity validation,
//! deterministic old-epoch replacement, export-vs-retire coordination, live reopen key checks,
//! and SoftHSM multi-process open serialization.

use std::collections::BTreeSet;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;
use umbel_store::admin::{KeyAdmin, RetiredMark, StoreAdmin};
use umbel_store::archive::ArchiveItem;
use umbel_store::conformance::{
    BeginEpoch, CarryKeys, Certification, CertificationScope, Damage, ENV_COUNT, ENV_ID, ENV_KIND,
    ENV_WRITER, GROUP_NAMES, Hooks, LaneOpen, STATE_GROUPS, SealedRow, SealedUnder, SeededFault,
    StateStores, Stores, Suite, WROTE_PREFIX, is_state_child, run_child, run_state_child,
    run_suite, samples, suite_cases, suite_projection,
};
use umbel_store::lane::LaneLimits;
use umbel_store::state::{Projection, StateError};
use umbel_store::{
    BackendDescriptor, BackendKind, ContentHash, DocGraph, DocumentStore, DocumentWrite, Edge,
    Envelope, Expect, GraphBatch, GraphStore, ListQuery, Node, ReaderFilter, StoreError,
};
use umbel_store_postgres::{
    ATTEST_KEY, DEFAULT_ROTATE_HOURS, KeyService, Keyring, KeyringBackend, LookupDomain,
    PaddingBucket, PgAdminConnection, PgConnectConfig, PgDocumentStore, PgEndpoint, PgGraphStore,
    PgIndex, PgMemoryStore, PgPool, PgRoleCredentials, PgSpaceAdmin, PgSpaceContext,
    PgStateContext, PgStateStores, Pkcs11Config, Pkcs11KeyService, PostgresKeyring, SCHEMA_VERSION,
    SchemaName, StateClockMode, TestKeyService, TxAccess, ValueAad, begin_read_tx,
    carry_memory_keys_after_import, check_readable_head, encode_hex, fill_random, lookup_value,
    migrate_keyring, migrate_meta, migrate_space, migrate_state, open_value, unwrap_data_key,
};
use umbel_testkit_pg::PgCluster;

use crate::memory_lookup::MEMORY_CONFORMANCE_GROUPS;

use crate::support::{
    ENV_SOFTHSM_LABEL, ENV_SOFTHSM_MODULE, ENV_SOFTHSM_PIN_FILE, admin_tcp_config,
    open_runtime_and_admin, run_with_isolated_softhsm,
};

const SPACE_META_FILE: &str = "pg-space.json";
const STATE_META_FILE: &str = "pg-state.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ClusterRef {
    host: String,
    port: u16,
    database: String,
    user: String,
    password_file: PathBuf,
    ca_file: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SpaceDescriptor {
    backend_id: String,
    space_id: String,
    schema_name: String,
    content: ClusterRef,
    content_superuser: ClusterRef,
    psql_bin: PathBuf,
    keyring: ClusterRef,
    pkcs11_module: PathBuf,
    pkcs11_label: String,
    pkcs11_pin_file: PathBuf,
}

struct LiveEnv {
    content: ClusterRef,
    content_superuser: ClusterRef,
    psql_bin: PathBuf,
    keyring: ClusterRef,
    content_admin: PgAdminConnection,
    content_runtime_user: String,
    pkcs11_module: PathBuf,
    pkcs11_label: String,
    pkcs11_pin_file: PathBuf,
}

static LIVE_ENV: OnceLock<LiveEnv> = OnceLock::new();

fn write_secret_file(path: &Path, secret: &str) {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .expect("create secret file");
        f.write_all(secret.as_bytes()).expect("write secret");
    }
    #[cfg(not(unix))]
    {
        fs::write(path, secret).expect("write secret");
    }
}

fn connect_runtime_pool(c: &ClusterRef) -> Result<PgPool, StoreError> {
    let pw = fs::read_to_string(&c.password_file)
        .map_err(|e| StoreError::Io(format!("read pg secret: {e}")))?;
    let cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: c.host.clone(),
            port: c.port,
        },
        &c.database,
        PgRoleCredentials::with_password(&c.user, pw.trim_end_matches(['\r', '\n'])),
    )
    .with_ca_file(&c.ca_file)
    .with_pool_size(4);
    PgPool::connect_runtime(cfg)
}

fn run_superuser_sql(psql_bin: &Path, c: &ClusterRef, sql: &str) -> Result<(), StoreError> {
    let pw = fs::read_to_string(&c.password_file)
        .map_err(|e| StoreError::Io(format!("read superuser secret: {e}")))?;
    let output = Command::new(psql_bin)
        .args([
            "-X",
            "-q",
            "-t",
            "-A",
            "-v",
            "ON_ERROR_STOP=1",
            "-h",
            &c.host,
            "-p",
            &c.port.to_string(),
            "-U",
            &c.user,
            "-d",
            &c.database,
            "-c",
            sql,
        ])
        .env("PGPASSWORD", pw.trim_end_matches(['\r', '\n']))
        .env("PGSSLMODE", "verify-full")
        .env("PGSSLROOTCERT", &c.ca_file)
        .env("PGCHANNELBINDING", "require")
        .env("PGCONNECT_TIMEOUT", "5")
        .output()
        .map_err(|e| StoreError::Io(format!("spawn psql: {e}")))?;
    if !output.status.success() {
        return Err(StoreError::Io(format!(
            "psql damage sql failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        )));
    }
    Ok(())
}

fn read_descriptor(dir: &Path) -> Result<SpaceDescriptor, StoreError> {
    let raw = fs::read(dir.join(SPACE_META_FILE))
        .map_err(|e| StoreError::Io(format!("read {SPACE_META_FILE}: {e}")))?;
    serde_json::from_slice(&raw)
        .map_err(|e| StoreError::Corrupt(format!("parse {SPACE_META_FILE}: {e}")))
}

const ENV_SOFTHSM_LOCK_SYNC_DIR: &str = "UMBEL_TEST_SOFTHSM_LOCK_SYNC_DIR";

fn softhsm_open_lock_path(pin_file: &Path) -> PathBuf {
    pin_file.with_file_name("softhsm-open.lock")
}

fn write_atomic_marker(path: &Path) -> Result<(), StoreError> {
    let tmp_path = path.with_extension("tmp");
    fs::write(&tmp_path, b"1")
        .map_err(|e| StoreError::Io(format!("write {}: {e}", tmp_path.display())))?;
    fs::rename(&tmp_path, path)
        .map_err(|e| StoreError::Io(format!("rename {}: {e}", path.display())))?;
    Ok(())
}

fn open_softhsm_lock_file(pin_file: &Path) -> Result<(PathBuf, fs::File), StoreError> {
    let lock_path = softhsm_open_lock_path(pin_file);
    let mut opts = fs::OpenOptions::new();
    opts.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let lock_file = opts
        .open(&lock_path)
        .map_err(|e| StoreError::Io(format!("open {}: {e}", lock_path.display())))?;
    Ok((lock_path, lock_file))
}

/// Acquire an exclusive OS advisory lock scoped to one throwaway `SoftHsmToken` directory.
///
/// SoftHSMv2 2.6.1 (`libsofthsm2 2.6.1-3` on Ubuntu CI) unconditionally rewrites `token.object`
/// on every `C_Login` (`Token::loginUser` -> `setTokenFlags` -> `ObjectFile::store`), calling
/// `ftruncate(0)` and releasing `F_WRLCK` in `File::unlock` before `fclose` flushes the stdio
/// buffer (fixed upstream in SoftHSMv2 PR #578 / 2.7.0). Two processes calling
/// `Pkcs11KeyService::open` concurrently against the same file-backed SoftHSM token can observe
/// an empty `token.object` in that window and fail closed with `Unavailable`. Serializing only
/// `Pkcs11KeyService::open` per token keeps all PostgreSQL pools, keyring verification, index
/// opens, and concurrent writes unserialized while avoiding the SoftHSMv2 2.6.1 file-flush race.
fn acquire_softhsm_open_lock(pin_file: &Path) -> Result<fs::File, StoreError> {
    let (lock_path, lock_file) = open_softhsm_lock_file(pin_file)?;
    match lock_file.try_lock() {
        Ok(()) => Ok(lock_file),
        Err(fs::TryLockError::WouldBlock) => {
            if let Some(sync_dir) = std::env::var_os(ENV_SOFTHSM_LOCK_SYNC_DIR) {
                write_atomic_marker(&PathBuf::from(sync_dir).join("waiting"))?;
            }
            lock_file
                .lock()
                .map_err(|e| StoreError::Io(format!("lock {}: {e}", lock_path.display())))?;
            Ok(lock_file)
        }
        Err(fs::TryLockError::Error(e)) => Err(StoreError::Io(format!(
            "try_lock {}: {e}",
            lock_path.display()
        ))),
    }
}

fn open_pkcs11_serialized(
    desc: &SpaceDescriptor,
    ks_cfg: Pkcs11Config,
) -> Result<Pkcs11KeyService, StoreError> {
    let lock_file = acquire_softhsm_open_lock(&desc.pkcs11_pin_file)?;
    if let Some(sync_dir) = std::env::var_os(ENV_SOFTHSM_LOCK_SYNC_DIR) {
        let dir = PathBuf::from(sync_dir);
        write_atomic_marker(&dir.join("acquired"))?;
        let release_path = dir.join("release");
        let deadline = Instant::now() + Duration::from_secs(15);
        while !release_path.exists() {
            if Instant::now() >= deadline {
                return Err(StoreError::Io(format!(
                    "timed out waiting for {}",
                    release_path.display()
                )));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    let res = Pkcs11KeyService::open(ks_cfg).map_err(|e| {
        eprintln!("conformance: Pkcs11KeyService::open failed: {e}");
        e.to_store_error()
    });
    drop(lock_file);
    res
}

fn open_context_and_keyring(
    desc: &SpaceDescriptor,
) -> Result<(PgSpaceContext, Arc<PostgresKeyring>), StoreError> {
    let content_pool = connect_runtime_pool(&desc.content)?;
    let keyring_pool = connect_runtime_pool(&desc.keyring)?;
    let ks_cfg = Pkcs11Config::from_pin_file(
        &desc.pkcs11_module,
        &desc.pkcs11_label,
        &desc.pkcs11_pin_file,
        0,
    )
    .map_err(|e| e.to_store_error())?;
    let ks: Arc<dyn KeyService> = Arc::new(open_pkcs11_serialized(desc, ks_cfg)?);
    let pg_kr = Arc::new(PostgresKeyring::open_verified(
        &content_pool,
        keyring_pool,
        ks,
    )?);
    let keyring = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
    let schema = SchemaName::parse(&desc.schema_name)?;
    let ctx = PgSpaceContext::new(
        content_pool,
        keyring,
        desc.backend_id.clone(),
        desc.space_id.clone(),
        schema,
        DEFAULT_ROTATE_HOURS,
    );
    Ok((ctx, pg_kr))
}

fn open_context(desc: &SpaceDescriptor) -> Result<PgSpaceContext, StoreError> {
    open_context_and_keyring(desc).map(|(ctx, _)| ctx)
}

/// Carry epoch keys and rebind pending memory rows across two schemas on archive restore (§6.2).
fn pg_carry_keys(source: &Path, target: &Path, _space: &str) -> Result<(), StoreError> {
    let (src_ctx, src_kr) = open_context_and_keyring(&read_descriptor(source)?)?;
    let (dst_ctx, _dst_kr) = open_context_and_keyring(&read_descriptor(target)?)?;
    carry_memory_keys_after_import(&src_kr, &src_ctx, &dst_ctx)
}

/// Seed each `SeededFault` via superuser SQL so forced RLS does not block test fault injection.
fn pg_damage(dir: &Path, _space: &str, fault: SeededFault) -> Result<(), StoreError> {
    let desc = read_descriptor(dir)?;
    let schema = SchemaName::parse(&desc.schema_name)?;
    let s = schema.as_str();
    let sql = match fault {
        SeededFault::DamagedRow => format!(
            "UPDATE {s}.documents \
             SET sealed_body = pg_catalog.set_byte(sealed_body, 0, \
                 (pg_catalog.get_byte(sealed_body, 0) OPERATOR(pg_catalog.#) 255)) \
             WHERE id_lookup OPERATOR(pg_catalog.=) (SELECT id_lookup FROM {s}.documents LIMIT 1)"
        ),
        SeededFault::MirrorDisagrees => format!(
            "UPDATE {s}.documents \
             SET access = pg_catalog.array_append(access, E'\\\\xdeadbeef'::bytea) \
             WHERE id_lookup OPERATOR(pg_catalog.=) (SELECT id_lookup FROM {s}.documents LIMIT 1)"
        ),
        SeededFault::RevisionGap => {
            format!("DELETE FROM {s}.changes WHERE rev OPERATOR(pg_catalog.=) 1")
        }
        SeededFault::AppliedPastHead => format!(
            "UPDATE {s}.graph_applied \
             SET rev = rev OPERATOR(pg_catalog.+) 5 \
             WHERE id OPERATOR(pg_catalog.=) 1"
        ),
    };
    run_superuser_sql(&desc.psql_bin, &desc.content_superuser, &sql)
}

fn pg_begin_epoch(dir: &Path, _space: &str) -> Result<(), StoreError> {
    let desc = read_descriptor(dir)?;
    let ctx = open_context(&desc)?;
    let _ = ctx.key_admin().begin_epoch_now()?;
    Ok(())
}

fn pg_sealed_under(dir: &Path, _space: &str, row: SealedRow<'_>) -> Result<u64, StoreError> {
    let (domain, key_str, table, col) = match row {
        SealedRow::Document(id) => (LookupDomain::DocId, id, "documents", "id_lookup"),
        SealedRow::Memory(id) => (
            LookupDomain::MemoryRecord,
            id,
            "memory_keys",
            "record_lookup",
        ),
    };
    let desc = read_descriptor(dir)?;
    let ctx = open_context(&desc)?;
    let schema = ctx.schema().clone();
    let pool = ctx.pool().clone();
    let keyring = Arc::clone(ctx.keyring());

    let mut live: Vec<u64> = {
        let inner = pool.inner().clone();
        let sc = schema.clone();
        pool.runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let head = check_readable_head(&tx, &sc).await?;
            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(head.live_epochs)
        })?
    };

    for _ in 0..6 {
        let mut lookups = Vec::with_capacity(live.len());
        for &ep in &live {
            let lk = keyring.lookup_key(&desc.backend_id, schema.as_str(), &desc.space_id, ep)?;
            lookups.push(lookup_value(&lk, domain, key_str.as_bytes()));
        }
        let inner = pool.inner().clone();
        let sc = schema.clone();
        let live_c = live.clone();
        let fetched: Result<i64, Vec<u64>> = pool.runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|_| StoreError::Busy)?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = check_readable_head(&tx, &sc).await?;
            if !head.live_epochs.iter().all(|e| live_c.contains(e)) {
                tx.commit()
                    .await
                    .map_err(|e| StoreError::Io(e.to_string()))?;
                return Ok(Err(head.live_epochs));
            }
            let s = sc.as_str();
            let r = tx
                .query_opt(
                    &format!("SELECT epoch FROM {s}.{table} WHERE {col} = ANY($1)"),
                    &[&lookups],
                )
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?
                .ok_or(StoreError::NotFound)?;
            tx.commit()
                .await
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(Ok(r.get(0)))
        })?;
        match fetched {
            Ok(ep_i64) => {
                return u64::try_from(ep_i64)
                    .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()));
            }
            Err(newer) => live = newer,
        }
    }
    Err(StoreError::Busy)
}

fn pg_lane_open(
    dir: &Path,
    _space: &str,
    limits: LaneLimits,
) -> Result<Arc<dyn DocumentStore>, StoreError> {
    let desc = read_descriptor(dir)?;
    let ctx = open_context(&desc)?;
    Ok(Arc::new(PgDocumentStore::new(ctx).with_lane_limits(limits)))
}

fn build_stores_from_dir(dir: &Path) -> Result<Stores, StoreError> {
    let desc = read_descriptor(dir)?;
    let cache_root = dir.join("index-cache");
    let ctx = open_context(&desc)?.with_index_cache_root(&cache_root);
    let pre_admin = PgSpaceAdmin::new(ctx.clone());
    // Section 6.3: opening a space with an unfinished retire mark rolls it forward immediately.
    pre_admin.open_and_roll_forward()?;
    let index = Arc::new(PgIndex::open(
        ctx.clone(),
        &cache_root,
        Duration::from_secs(5),
    )?);
    let admin = Arc::new(PgSpaceAdmin::new(ctx.clone()).with_index(Arc::clone(&index)));
    let docs = Arc::new(PgDocumentStore::new(ctx.clone()));
    let graph = Arc::new(PgGraphStore::new(ctx.clone()));
    let memory = Arc::new(PgMemoryStore::new(ctx));

    let carry: CarryKeys = pg_carry_keys;
    let damage: Damage = pg_damage;
    let begin: BeginEpoch = pg_begin_epoch;
    let sealed: SealedUnder = pg_sealed_under;
    let lane_open: LaneOpen = pg_lane_open;

    Ok(Stores {
        documents: docs,
        graph,
        index: Some(index),
        memory: Some(memory),
        memory_restore: None,
        lane: Some(lane_open),
        admin: Some(admin),
        hooks: Hooks {
            carry_keys: Some(carry),
            damage: Some(damage),
            begin_epoch: Some(begin),
            sealed_under: Some(sealed),
        },
    })
}

fn open_state_context(desc: &SpaceDescriptor) -> Result<PgStateContext, StoreError> {
    let content_pool = connect_runtime_pool(&desc.content)?;
    let keyring_pool = connect_runtime_pool(&desc.keyring)?;
    let ks_cfg = Pkcs11Config::from_pin_file(
        &desc.pkcs11_module,
        &desc.pkcs11_label,
        &desc.pkcs11_pin_file,
        0,
    )
    .map_err(|e| e.to_store_error())?;
    let ks: Arc<dyn KeyService> = Arc::new(open_pkcs11_serialized(desc, ks_cfg)?);
    let pg_kr = Arc::new(PostgresKeyring::open_verified(
        &content_pool,
        keyring_pool,
        ks,
    )?);
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let schema = SchemaName::parse(&desc.schema_name)?;
    Ok(PgStateContext::new(
        content_pool,
        keyring,
        desc.backend_id.clone(),
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    )
    .with_clock_mode(StateClockMode::Caller)
    .with_key_namespace(schema.as_str()))
}

fn read_state_descriptor(dir: &Path) -> Result<SpaceDescriptor, StateError> {
    let raw = fs::read(dir.join(STATE_META_FILE)).map_err(|e| StateError::Failed {
        store: "state",
        message: format!("read {STATE_META_FILE}: {e}"),
    })?;
    serde_json::from_slice(&raw).map_err(|e| StateError::Corrupt {
        store: "state",
        message: format!("parse {STATE_META_FILE}: {e}"),
    })
}

fn build_state_stores_from_dir(
    dir: &Path,
    projection: Arc<dyn Projection>,
) -> Result<StateStores, StateError> {
    let desc = read_state_descriptor(dir)?;
    let ctx = open_state_context(&desc).map_err(StateError::from)?;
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
}

fn spawn_writer_child(dir: &Path) -> Command {
    let mut cmd = Command::new(std::env::current_exe().expect("current_exe"));
    cmd.args(["--exact", "conformance::writer_child", "--nocapture"])
        .env(ENV_WRITER, dir);
    cmd
}

/// Child entry point for multi-process conformance cases (space and `state_*` groups).
#[test]
fn writer_child() {
    let Some(dir) = std::env::var_os(ENV_WRITER) else {
        return;
    };
    let dir = PathBuf::from(dir);
    if is_state_child() {
        let stores =
            build_state_stores_from_dir(&dir, suite_projection()).expect("open state stores");
        run_state_child(&stores).expect("conformance state child");
        return;
    }
    let stores = build_stores_from_dir(&dir).expect("open stores in writer child");
    run_child(&stores).expect("conformance writer child");
}

/// Certify `umbel-store-postgres` at [`CertificationScope::Full`] (all 38 conformance groups:
/// 30 space groups + 8 `state_*` groups = 268 cases, 0 failures, 0 skips) running as the runtime
/// role against separate PostgreSQL content and keyring clusters with SoftHSM (`Pkcs11KeyService`).
#[test]
fn the_suite_certifies_the_postgres_backend_at_full_scope() {
    run_with_isolated_softhsm(
        "conformance::the_suite_certifies_the_postgres_backend_at_full_scope",
        |pkcs11_svc| {
            let content_cluster = PgCluster::start().expect("content cluster");
            let keyring_cluster = PgCluster::start().expect("keyring cluster");
            let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
            let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

            migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
            migrate_keyring(&keyring_admin, keyring_cluster.runtime().user())
                .expect("migrate_keyring");

            let server_info = content_pool
                .probe_server_info()
                .expect("probe server info as runtime role");
            let pg_kr = Arc::new(
                PostgresKeyring::open_verified(&content_pool, keyring_pool, Arc::new(pkcs11_svc))
                    .expect("open verified keyring for attest key"),
            );
            pg_kr
                .bootstrap_root_and_core_keys()
                .expect("bootstrap core keyring keys");
            let attest_kr = Keyring::new(pg_kr as Arc<dyn KeyringBackend>);
            let attest_key = attest_kr
                .long_lived_key(ATTEST_KEY)
                .expect("mint/load attest key");

            let secrets_dir = tempfile::tempdir().expect("secrets dir");
            let content_pw = secrets_dir.path().join("content.pw");
            let content_su_pw = secrets_dir.path().join("content-su.pw");
            let keyring_pw = secrets_dir.path().join("keyring.pw");
            write_secret_file(&content_pw, content_cluster.runtime().password());
            write_secret_file(&content_su_pw, content_cluster.superuser().password());
            write_secret_file(&keyring_pw, keyring_cluster.runtime().password());

            let content_ref = ClusterRef {
                host: content_cluster.host().to_owned(),
                port: content_cluster.port(),
                database: content_cluster.database().to_owned(),
                user: content_cluster.runtime().user().to_owned(),
                password_file: content_pw,
                ca_file: content_cluster.tls().ca_file().to_path_buf(),
            };
            let content_su_ref = ClusterRef {
                host: content_cluster.host().to_owned(),
                port: content_cluster.port(),
                database: content_cluster.database().to_owned(),
                user: content_cluster.superuser().user().to_owned(),
                password_file: content_su_pw,
                ca_file: content_cluster.tls().ca_file().to_path_buf(),
            };
            let keyring_ref = ClusterRef {
                host: keyring_cluster.host().to_owned(),
                port: keyring_cluster.port(),
                database: keyring_cluster.database().to_owned(),
                user: keyring_cluster.runtime().user().to_owned(),
                password_file: keyring_pw,
                ca_file: keyring_cluster.tls().ca_file().to_path_buf(),
            };
            let module_path =
                PathBuf::from(std::env::var_os(ENV_SOFTHSM_MODULE).expect("module env"));
            let label = std::env::var(ENV_SOFTHSM_LABEL).expect("label env");
            let pin_file =
                PathBuf::from(std::env::var_os(ENV_SOFTHSM_PIN_FILE).expect("pin file env"));

            let admin_for_factory = PgAdminConnection::connect_with(
                admin_tcp_config(&content_cluster),
                Arc::clone(content_pool.runtime()),
            )
            .expect("content admin");

            let _ = LIVE_ENV.set(LiveEnv {
                content: content_ref,
                content_superuser: content_su_ref,
                psql_bin: content_cluster.binaries().psql().to_path_buf(),
                keyring: keyring_ref,
                content_admin: admin_for_factory,
                content_runtime_user: content_cluster.runtime().user().to_owned(),
                pkcs11_module: module_path,
                pkcs11_label: label,
                pkcs11_pin_file: pin_file,
            });

            let factory = |dir: &Path, space: &str| -> Result<Stores, StoreError> {
                let meta_path = dir.join(SPACE_META_FILE);
                if !meta_path.exists() {
                    let env = LIVE_ENV.get().expect("live env");
                    let mut rand = [0u8; 8];
                    fill_random(&mut rand)?;
                    let unique_space = format!("{space}-{}", encode_hex(&rand));
                    let mut naming_key = [0u8; 32];
                    fill_random(&mut naming_key)?;
                    let schema = SchemaName::for_space(&naming_key, &unique_space);
                    migrate_space(
                        &env.content_admin,
                        &schema,
                        &env.content_runtime_user,
                        &format!("st-{unique_space}"),
                    )?;
                    let desc = SpaceDescriptor {
                        backend_id: "main".to_owned(),
                        space_id: space.to_owned(),
                        schema_name: schema.as_str().to_owned(),
                        content: env.content.clone(),
                        content_superuser: env.content_superuser.clone(),
                        psql_bin: env.psql_bin.clone(),
                        keyring: env.keyring.clone(),
                        pkcs11_module: env.pkcs11_module.clone(),
                        pkcs11_label: env.pkcs11_label.clone(),
                        pkcs11_pin_file: env.pkcs11_pin_file.clone(),
                    };
                    let json = serde_json::to_vec(&desc).unwrap();
                    fs::write(&meta_path, json).map_err(|e| StoreError::Io(e.to_string()))?;
                    let ctx = open_context(&desc)?;
                    ctx.key_admin().initialize_epoch()?;
                }
                build_stores_from_dir(dir)
            };

            let state_factory =
                |dir: &Path, projection: Arc<dyn Projection>| -> Result<StateStores, StateError> {
                    let meta_path = dir.join(STATE_META_FILE);
                    if !meta_path.exists() {
                        let env = LIVE_ENV.get().expect("live env");
                        let mut rand = [0u8; 8];
                        fill_random(&mut rand).map_err(StateError::from)?;
                        let unique_state = format!("state-{}", encode_hex(&rand));
                        let mut naming_key = [0u8; 32];
                        fill_random(&mut naming_key).map_err(StateError::from)?;
                        let schema = SchemaName::for_space(&naming_key, &unique_state);
                        migrate_state(
                            &env.content_admin,
                            &schema,
                            &env.content_runtime_user,
                            &format!("st-{unique_state}"),
                        )
                        .map_err(StateError::from)?;
                        let desc = SpaceDescriptor {
                            backend_id: "main".to_owned(),
                            space_id: "@state".to_owned(),
                            schema_name: schema.as_str().to_owned(),
                            content: env.content.clone(),
                            content_superuser: env.content_superuser.clone(),
                            psql_bin: env.psql_bin.clone(),
                            keyring: env.keyring.clone(),
                            pkcs11_module: env.pkcs11_module.clone(),
                            pkcs11_label: env.pkcs11_label.clone(),
                            pkcs11_pin_file: env.pkcs11_pin_file.clone(),
                        };
                        let json = serde_json::to_vec(&desc).unwrap();
                        fs::write(&meta_path, json).map_err(|e| StateError::Failed {
                            store: "state",
                            message: e.to_string(),
                        })?;
                        let ctx = open_state_context(&desc).map_err(StateError::from)?;
                        ctx.key_admin()
                            .initialize_epoch()
                            .map_err(StateError::from)?;
                    }
                    build_state_stores_from_dir(dir, projection)
                };

            let started = Instant::now();
            let report = run_suite(&Suite {
                factory: &factory,
                spawn_writer: Some(spawn_writer_child),
                state: Some(&state_factory),
            });
            println!("{report}");
            println!(
                "postgres full certification: {} groups, {} cases, {} skipped, {} failed (PG {}, {:.2}s)",
                report.groups.len(),
                report.cases(),
                report.skipped().len(),
                report.failures().len(),
                server_info.version,
                started.elapsed().as_secs_f64()
            );

            report.assert_passed();
            assert!(
                report.skipped().is_empty(),
                "unexpected skipped cases ({:?}):\n{report}",
                report.skipped()
            );

            let backend = BackendDescriptor {
                kind: BackendKind::Postgres,
                crate_name: "umbel-store-postgres".to_owned(),
                crate_version: env!("CARGO_PKG_VERSION").to_owned(),
                schema_version: SCHEMA_VERSION,
                server: Some(server_info),
                has_epochs: true,
            };
            let at = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| {
                    i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
                });
            let certification = report.assert_certified(&backend, at);
            let expected_cases: usize = suite_cases().iter().map(|(_, c)| c.len()).sum();
            assert_eq!(report.groups.len(), GROUP_NAMES.len());
            assert_eq!(certification.scope, CertificationScope::Full);
            assert_eq!(certification.suite.groups, 38);
            assert_eq!(certification.suite.cases as usize, expected_cases);
            assert_eq!(certification.suite.cases as usize, report.cases());
            assert_eq!(certification.suite.store_traits, 5);
            assert_eq!(certification.suite.suite_version, 5);
            assert!(certification.passed());
            assert!(certification.satisfies(CertificationScope::Space));
            assert!(
                certification.satisfies(CertificationScope::Full),
                "Full certification must satisfy deployment.state checks"
            );
            assert!(
                certification.server.is_some(),
                "postgres certification must name its server"
            );

            for group in MEMORY_CONFORMANCE_GROUPS {
                assert!(
                    report.group(group).is_some(),
                    "memory group `{group}` must run in full certification"
                );
            }
            for group in STATE_GROUPS {
                assert!(
                    report.group(group).is_some(),
                    "state group `{group}` must run in full certification"
                );
            }
            for (group, cases) in [
                ("graph", 10),
                ("index", 13),
                ("lane", 21),
                ("standing", 18),
                ("matching", 18),
                ("quota", 7),
                ("exactness", 7),
                ("admin", 9),
                ("archive", 6),
                ("instances", 6),
                ("crash", 6),
                ("rotation", 5),
                ("memory_erase", 8),
                ("memory_exactness", 3),
                ("state_events", 6),
                ("state_cursors", 5),
                ("state_nonces", 3),
                ("state_limits", 4),
                ("state_person", 5),
                ("state_tasks", 13),
                ("state_usage", 5),
                ("state_keys", 4),
            ] {
                let found = report.group(group).unwrap_or_else(|| panic!("{group} ran"));
                assert_eq!(found.cases.len(), cases, "{found:?}");
            }

            let signed = certification.sign(attest_key.as_slice());
            assert_eq!(signed["outcome"], "passed");
            assert_eq!(signed["scope"], "full");
            assert_eq!(signed["suite"]["cases"], report.cases());
            assert!(Certification::verify_signed_for_scope(
                &signed,
                attest_key.as_slice(),
                CertificationScope::Space
            ));
            assert!(
                Certification::verify_signed_for_scope(
                    &signed,
                    attest_key.as_slice(),
                    CertificationScope::Full
                ),
                "signed Full report must verify for deployment.state (Full scope)"
            );
            let mut tampered = signed.clone();
            tampered["scope"] = json!("space");
            assert!(
                !Certification::verify_signed_for_scope(
                    &tampered,
                    attest_key.as_slice(),
                    CertificationScope::Space
                ),
                "tampering scope on a signed Full report must break MAC verification"
            );
            if let Ok(path) = std::env::var("UMBEL_PG_CERTIFICATION_OUT") {
                let text = serde_json::to_string_pretty(&signed).expect("the report as JSON");
                fs::write(&path, format!("{text}\n")).expect("writing the report");
            }
        },
    );
}

fn test_envelope(access: &[&str], at: &str) -> Envelope {
    let mut env = samples::envelope(access, "trace-pg", at);
    env.space = "pg-extras".to_owned();
    env
}

fn test_doc(id: &str, access: &[&str], body: &str, at: &str) -> DocumentWrite {
    let mut doc = samples::document(id, access, body, "trace-pg");
    doc.space = "pg-extras".to_owned();
    doc.envelope = test_envelope(access, at);
    doc
}

#[test]
fn pg_cache_invalidation_holds_forget_history_and_graph_access_sync() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");
    let schema = SchemaName::for_space(&[0x61u8; 32], "pg-extras");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-pg-extras",
    )
    .expect("migrate_space");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let ctx = PgSpaceContext::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "pg-extras",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    )
    .with_id_cache_ttl(Duration::from_secs(60));
    ctx.key_admin().initialize_epoch().expect("init epoch 1");

    let docs = PgDocumentStore::new(ctx.clone());
    let graph = PgGraphStore::new(ctx.clone());
    let admin = PgSpaceAdmin::new(ctx.clone());
    let everyone = ReaderFilter::tokens(vec!["space".to_owned()]).expect("everyone");
    let ada = ReaderFilter::tokens(vec!["principal:human:ada".to_owned()]).expect("ada");

    // 1. Held documents lifecycle: put_document_held, unheld_documents, hold_document.
    let m1 = docs
        .put_document_held(
            test_doc("notes/a", &["space"], "alpha", "2026-11-30T10:00:00.000Z"),
            Expect::Absent,
        )
        .expect("put_document_held");
    let m2 = docs
        .put_document(
            test_doc("notes/b", &["space"], "beta", "2026-11-30T10:00:01.000Z"),
            Expect::Absent,
        )
        .expect("put_document");
    assert_eq!(docs.unheld_documents("notes").expect("unheld"), 1);
    assert!(
        !docs
            .hold_document("notes/b", &ContentHash::of(b"wrong"))
            .expect("hold wrong hash")
    );
    assert!(
        docs.hold_document("notes/b", &m2.content_hash)
            .expect("hold matching hash")
    );
    assert_eq!(
        docs.unheld_documents("notes").expect("unheld after hold"),
        0
    );
    assert!(
        docs.hold_document("notes/a", &m1.content_hash)
            .expect("re-hold")
    );

    // 2. Host-side sorted-id cache hits on repeat list_documents, invalidates on write & epoch
    //    change, and remains accurate mid-rotation!
    let (hits0, misses0) = (ctx.id_cache().hits(), ctx.id_cache().misses());
    let page1 = docs
        .list_documents(&ListQuery::all(10), &everyone)
        .expect("list 1");
    assert_eq!(page1.items.len(), 2);
    let (hits1, misses1) = (ctx.id_cache().hits(), ctx.id_cache().misses());
    assert_eq!(hits1, hits0);
    assert_eq!(misses1, misses0 + 1);
    assert_eq!(admin.id_cache_size(), 1);

    let page2 = docs
        .list_documents(&ListQuery::all(10), &everyone)
        .expect("list 2");
    assert_eq!(page2.items.len(), 2);
    let (hits2, misses2) = (ctx.id_cache().hits(), ctx.id_cache().misses());
    assert_eq!(
        hits2,
        hits1 + 1,
        "second list at same doc_rev must hit cache"
    );
    assert_eq!(misses2, misses1);

    // Begin epoch 2: live_epochs changes from [1] to [1, 2], causing cache miss & fresh fill.
    ctx.key_admin().begin_epoch_now().expect("begin epoch 2");
    let page3 = docs
        .list_documents(&ListQuery::all(10), &everyone)
        .expect("list after begin_epoch");
    assert_eq!(page3.items.len(), 2);
    let misses3 = ctx.id_cache().misses();
    assert_eq!(misses3, misses2 + 1, "live_epochs change must miss cache");

    // Rewrap 1 row into epoch 2 while doc_rev and live_epochs stay unchanged: cache hits AND
    // paging still finds both rows (one on epoch 2, one on epoch 1).
    let hits_before_mid = ctx.id_cache().hits();
    let step = ctx.key_admin().rotate_step(1).expect("rotate 1 row");
    assert_eq!(step.rotated_rows, 1);
    let page4 = docs
        .list_documents(&ListQuery::all(10), &everyone)
        .expect("list mid-rotation");
    assert_eq!(page4.items.len(), 2);
    assert_eq!(
        ctx.id_cache().hits(),
        hits_before_mid + 1,
        "mid-rotation list at same doc_rev and live_epochs must hit cache"
    );

    // `show` reports positive PostgreSQL schema relation size and non-zero `id_cache_size`
    // (one entry from `live_epochs = [1]` and one from `live_epochs = [1, 2]`).
    let shown_before = admin.show(&everyone, true).expect("show with totals");
    assert!(
        shown_before.database_bytes > 0,
        "show must report non-zero PostgreSQL schema bytes"
    );
    assert_eq!(shown_before.id_cache_size, Some(2));

    // 3. Graph-origin access sync + `show` cross-epoch endpoint readability: tightening a
    //    document's access immediately hides its graph rows from `everyone`, while `ada` and
    //    derivation still see them; an edge whose origin is readable by `everyone` but whose
    //    target node is only readable by `ada` must be excluded from both `subgraph` AND
    //    `admin.show(&everyone, false).counts.edges`; deleting the document hides its graph rows
    //    from all non-derivation readers until `graph.apply(None)`.
    let head = docs.head().expect("head");
    graph
        .apply(
            GraphBatch {
                entries: vec![
                    (
                        "notes/a".to_owned(),
                        Some(DocGraph {
                            nodes: vec![
                                Node {
                                    id: "doc:a".to_owned(),
                                    kind: "document".to_owned(),
                                    label: "A".to_owned(),
                                },
                                Node {
                                    id: "tag:x".to_owned(),
                                    kind: "tag".to_owned(),
                                    label: "X".to_owned(),
                                },
                            ],
                            edges: vec![Edge {
                                from: "doc:a".to_owned(),
                                to: "tag:x".to_owned(),
                                kind: "tagged".to_owned(),
                                weight: 1,
                            }],
                        }),
                    ),
                    (
                        "notes/b".to_owned(),
                        Some(DocGraph {
                            nodes: vec![Node {
                                id: "doc:b".to_owned(),
                                kind: "document".to_owned(),
                                label: "B".to_owned(),
                            }],
                            edges: vec![Edge {
                                from: "doc:b".to_owned(),
                                to: "doc:a".to_owned(),
                                kind: "links".to_owned(),
                                weight: 1,
                            }],
                        }),
                    ),
                ],
            },
            head,
        )
        .expect("graph apply");
    assert_eq!(
        graph.subgraph(&everyone).expect("sub everyone").nodes.len(),
        3
    );
    assert_eq!(
        admin
            .show(&everyone, false)
            .expect("show before tighten")
            .counts
            .edges,
        2
    );

    // Tighten notes/a to only `principal:human:ada`: invalidates the sorted-id cache and hides
    // both `doc:a` (its node) and the `doc:b -> doc:a` edge from `everyone`.
    let misses_before_tighten = ctx.id_cache().misses();
    docs.put_document(
        test_doc(
            "notes/a",
            &["principal:human:ada"],
            "alpha-private",
            "2026-11-30T10:00:05.000Z",
        ),
        Expect::Any,
    )
    .expect("tighten access");
    assert_eq!(
        admin.id_cache_size(),
        0,
        "put_document must invalidate host sorted-id cache"
    );
    let _ = docs
        .list_documents(&ListQuery::all(10), &everyone)
        .expect("list after tighten");
    assert_eq!(ctx.id_cache().misses(), misses_before_tighten + 1);

    let sub_everyone_after = graph
        .subgraph(&everyone)
        .expect("sub everyone after tighten");
    assert_eq!(sub_everyone_after.nodes.len(), 1);
    assert!(
        sub_everyone_after.edges.is_empty(),
        "edge pointing to unreadable endpoint node must be hidden from everyone"
    );
    let show_everyone_after = admin
        .show(&everyone, true)
        .expect("show everyone after tighten");
    assert_eq!(show_everyone_after.counts.nodes, 1);
    assert_eq!(
        show_everyone_after.counts.edges, 0,
        "admin.show().counts.edges must exclude edges with unreadable endpoints"
    );
    assert_eq!(
        show_everyone_after.totals.as_ref().expect("totals").edges,
        2
    );
    assert_eq!(graph.subgraph(&ada).expect("sub ada").nodes.len(), 2);
    assert_eq!(graph.subgraph(&ada).expect("sub ada edges").edges.len(), 1);

    // Delete notes/a: invalidates cache and hides graph rows from `ada`, still visible to
    // derivation.
    docs.delete_document(
        "notes/a",
        Expect::Any,
        test_envelope(&["principal:human:ada"], "2026-11-30T10:00:06.000Z"),
    )
    .expect("delete notes/a");
    assert_eq!(
        admin.id_cache_size(),
        0,
        "delete_document must invalidate host sorted-id cache"
    );
    assert!(
        graph
            .subgraph(&ada)
            .expect("sub ada after delete")
            .nodes
            .is_empty(),
        "deleted document must hide graph rows from non-derivation readers"
    );
    assert_eq!(
        graph
            .subgraph(&ReaderFilter::derivation())
            .expect("sub derivation after delete")
            .nodes
            .len(),
        3
    );

    // 4. `forget_record_history` clears old change hashes AND re-seals under a genuinely new
    //    `DataKey` (unwrapped bytes differ, and old `sealed_meta` fails to open under the new
    //    key, section 8.1).
    let r1 = docs
        .put_record(
            "plug",
            "note",
            "rec-1",
            json!({ "v": 1 }),
            test_envelope(&["space"], "2026-11-30T10:01:00.000Z"),
            Expect::Absent,
        )
        .expect("put_record v1");
    let r2 = docs
        .put_record(
            "plug",
            "note",
            "rec-1",
            json!({ "v": 2 }),
            test_envelope(&["space"], "2026-11-30T10:01:01.000Z"),
            Expect::Any,
        )
        .expect("put_record v2");

    let fetch_change_crypto = |rev: u64| -> (u64, Vec<u8>, Vec<u8>) {
        let inner = content_pool.inner().clone();
        let s = schema.as_str().to_owned();
        let rev_i64 = i64::try_from(rev).unwrap();
        content_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                let row = tx
                    .query_one(
                        &format!(
                            "SELECT epoch, wrapped_key, sealed_meta FROM {s}.changes WHERE rev = $1"
                        ),
                        &[&rev_i64],
                    )
                    .await
                    .unwrap();
                tx.commit().await.unwrap();
                let ep = u64::try_from(row.get::<_, i64>(0)).unwrap();
                Ok((ep, row.get(1), row.get(2)))
            })
            .expect("fetch change crypto")
    };
    let (ep_before, wk_before, meta_before) = fetch_change_crypto(r1.rev);
    let forgotten = docs
        .forget_record_history("plug", "note", "rec-1")
        .expect("forget_record_history");
    assert_eq!(forgotten, 1);
    let (ep_after, wk_after, _meta_after) = fetch_change_crypto(r1.rev);
    assert_ne!(
        wk_before, wk_after,
        "redacted change row must be re-sealed under a fresh DataKey (section 8.1)"
    );
    let ek_before = keyring
        .epoch_key("main", schema.as_str(), ep_before)
        .expect("ek_before");
    let ek_after = keyring
        .epoch_key("main", schema.as_str(), ep_after)
        .expect("ek_after");
    let rev_pk = i64::try_from(r1.rev).unwrap().to_be_bytes();
    let dk_before = unwrap_data_key(
        &ek_before,
        "pg-extras",
        ep_before,
        "changes",
        &rev_pk,
        &wk_before,
    )
    .expect("unwrap dk_before");
    let dk_after = unwrap_data_key(
        &ek_after,
        "pg-extras",
        ep_after,
        "changes",
        &rev_pk,
        &wk_after,
    )
    .expect("unwrap dk_after");
    assert!(
        dk_before.as_bytes() != dk_after.as_bytes(),
        "forget_record_history must mint a distinct 256-bit DataKey, not merely re-wrap"
    );
    let meta_aad = ValueAad {
        space_id: "pg-extras",
        table: "changes",
        row_id: "plug/note/rec-1",
        rev: r1.rev,
        column: "sealed_meta",
    };
    assert!(
        open_value(&dk_before, &meta_aad, &meta_before, PaddingBucket::Content).is_ok(),
        "old sealed_meta must open under old DataKey"
    );
    assert!(
        open_value(&dk_after, &meta_aad, &meta_before, PaddingBucket::Content).is_err(),
        "old sealed_meta must not open under the new DataKey"
    );

    let all_changes = docs
        .changes(0, 100, &ReaderFilter::derivation(), None)
        .expect("changes");
    let ch1 = all_changes.iter().find(|c| c.rev == r1.rev).expect("ch1");
    let ch2 = all_changes.iter().find(|c| c.rev == r2.rev).expect("ch2");
    assert!(ch1.content_hash.is_none(), "old record change hash cleared");
    assert!(
        ch2.content_hash.is_some(),
        "current record change hash kept"
    );
}

#[test]
fn pg_review_regressions_tamper_reopen_export_and_old_epoch_replace() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

    let secrets_dir = tempfile::tempdir().expect("secrets dir");
    let content_su_pw = secrets_dir.path().join("content-su.pw");
    let keyring_su_pw = secrets_dir.path().join("keyring-su.pw");
    write_secret_file(&content_su_pw, content_cluster.superuser().password());
    write_secret_file(&keyring_su_pw, keyring_cluster.superuser().password());
    let content_su = ClusterRef {
        host: content_cluster.host().to_owned(),
        port: content_cluster.port(),
        database: content_cluster.database().to_owned(),
        user: content_cluster.superuser().user().to_owned(),
        password_file: content_su_pw,
        ca_file: content_cluster.tls().ca_file().to_path_buf(),
    };
    let keyring_su = ClusterRef {
        host: keyring_cluster.host().to_owned(),
        port: keyring_cluster.port(),
        database: keyring_cluster.database().to_owned(),
        user: keyring_cluster.superuser().user().to_owned(),
        password_file: keyring_su_pw,
        ca_file: keyring_cluster.tls().ca_file().to_path_buf(),
    };
    let psql_bin = content_cluster.binaries().psql().to_path_buf();

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let everyone = ReaderFilter::tokens(vec!["space".to_owned()]).expect("everyone");

    let mk_space = |tag: &str, seed: u8| -> (SchemaName, PgSpaceContext) {
        let schema = SchemaName::for_space(&[seed; 32], tag);
        migrate_space(
            &content_admin,
            &schema,
            content_cluster.runtime().user(),
            &format!("st-{tag}"),
        )
        .expect("migrate_space");
        let ctx = PgSpaceContext::new(
            content_pool.clone(),
            Arc::clone(&keyring),
            "main",
            "pg-extras",
            schema.clone(),
            DEFAULT_ROTATE_HOURS,
        );
        ctx.key_admin().initialize_epoch().expect("init epoch");
        (schema, ctx)
    };

    // --- 1. `check()` catches revived deleted rows, rolled-back versions, and withheld rows ---
    {
        let (schema, ctx) = mk_space("tamper-rows", 0x71);
        let s = schema.as_str();
        let docs = PgDocumentStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx.clone());

        docs.put_document(
            test_doc("notes/live", &["space"], "v1", "2026-11-30T10:00:00Z"),
            Expect::Absent,
        )
        .expect("put live v1");
        // Snapshot the authentic v1 row in a scratch table owned by superuser.
        run_superuser_sql(
            &psql_bin,
            &content_su,
            &format!("CREATE TABLE {s}._saved_v1 AS TABLE {s}.documents"),
        )
        .expect("save v1");

        docs.put_document(
            test_doc("notes/live", &["space"], "v2", "2026-11-30T10:00:01Z"),
            Expect::Any,
        )
        .expect("put live v2");
        docs.put_document(
            test_doc("notes/gone", &["space"], "bye", "2026-11-30T10:00:02Z"),
            Expect::Absent,
        )
        .expect("put gone");
        run_superuser_sql(
            &psql_bin,
            &content_su,
            &format!(
                "CREATE TABLE {s}._saved_gone AS \
                 SELECT * FROM {s}.documents \
                 WHERE id_lookup NOT IN (SELECT id_lookup FROM {s}._saved_v1)"
            ),
        )
        .expect("save gone");
        docs.delete_document(
            "notes/gone",
            Expect::Any,
            test_envelope(&["space"], "2026-11-30T10:00:03Z"),
        )
        .expect("delete gone");
        assert!(admin.check().expect("healthy before tamper").healthy());

        // (a) Revive deleted document row.
        run_superuser_sql(
            &psql_bin,
            &content_su,
            &format!("INSERT INTO {s}.documents SELECT * FROM {s}._saved_gone"),
        )
        .expect("revive deleted row");
        assert!(
            !admin.check().expect("check revived").healthy(),
            "check() must fail on a revived deleted document row"
        );
        run_superuser_sql(
            &psql_bin,
            &content_su,
            &format!(
                "DELETE FROM {s}.documents \
                 WHERE id_lookup IN (SELECT id_lookup FROM {s}._saved_gone)"
            ),
        )
        .expect("clean revived");
        assert!(admin.check().expect("healthy after clean").healthy());

        // (b) Roll back live document from v2 to authentic v1.
        run_superuser_sql(
            &psql_bin,
            &content_su,
            &format!(
                "CREATE TABLE {s}._saved_v2 AS TABLE {s}.documents; \
                 DELETE FROM {s}.documents; \
                 INSERT INTO {s}.documents SELECT * FROM {s}._saved_v1"
            ),
        )
        .expect("rollback v1");
        assert!(
            !admin.check().expect("check rolled back").healthy(),
            "check() must fail on a rolled-back authentic older row"
        );

        // (c) Withhold live document completely.
        run_superuser_sql(
            &psql_bin,
            &content_su,
            &format!("DELETE FROM {s}.documents"),
        )
        .expect("withhold row");
        assert!(
            !admin.check().expect("check withheld").healthy(),
            "check() must fail on a withheld live document row"
        );
        run_superuser_sql(
            &psql_bin,
            &content_su,
            &format!(
                "INSERT INTO {s}.documents SELECT * FROM {s}._saved_v2; \
                 DROP TABLE {s}._saved_v1, {s}._saved_v2, {s}._saved_gone"
            ),
        )
        .expect("restore v2");
        assert!(admin.check().expect("healthy after restore").healthy());
    }

    // --- 2. Import validation & non-fractional RFC 3339 timestamp round-trip ---
    {
        let (_src_schema, src_ctx) = mk_space("imp-src", 0x72);
        let (_dst_schema, dst_ctx) = mk_space("imp-dst", 0x73);
        let (_bad_schema, bad_ctx) = mk_space("imp-bad", 0x74);

        let src_docs = PgDocumentStore::new(src_ctx.clone());
        let src_admin = PgSpaceAdmin::new(src_ctx.clone());
        let dst_docs = PgDocumentStore::new(dst_ctx.clone());
        let dst_admin = PgSpaceAdmin::new(dst_ctx.clone());
        let bad_admin = PgSpaceAdmin::new(bad_ctx.clone());

        // Non-fractional RFC 3339 timestamp (`...Z` without `.000`) is normalized consistently
        // across write, `changes()`, export, and restore.
        src_docs
            .put_document(
                test_doc("notes/no-frac", &["space"], "hello", "2026-11-30T10:00:00Z"),
                Expect::Absent,
            )
            .expect("put non-fractional");
        let src_changes = src_docs
            .changes(0, 100, &everyone, None)
            .expect("src changes");
        assert_eq!(src_changes.len(), 1);
        assert_eq!(src_changes[0].at, "2026-11-30T10:00:00.000Z");

        let snap = src_admin.snapshot().expect("snapshot");
        let mut items = Vec::new();
        snap.export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .expect("export");

        let mut iter = items.clone().into_iter().map(Ok);
        dst_admin.import(&mut iter).expect("import valid archive");
        assert!(dst_admin.check().expect("dst check").healthy());
        assert_eq!(
            dst_docs
                .get_document("notes/no-frac", &everyone)
                .expect("get imported")
                .expect("present")
                .id,
            "notes/no-frac"
        );
        let dst_changes = dst_docs
            .changes(0, 100, &everyone, None)
            .expect("dst changes");
        assert_eq!(
            dst_changes, src_changes,
            "restored change feed (including `at`) must equal source change feed"
        );

        // Orphan document item (without its matching change) must be rejected before commit.
        let doc_only: Vec<ArchiveItem> = items
            .iter()
            .filter(|i| matches!(i, ArchiveItem::Document { .. }))
            .cloned()
            .collect();
        let mut orphan_iter = doc_only.into_iter().map(Ok);
        assert!(
            matches!(
                bad_admin.import(&mut orphan_iter),
                Err(StoreError::Invalid(_))
            ),
            "import must reject a document item missing its matching change"
        );

        // Inconsistent change access (change claims different readers than its matching document)
        // must be rejected before commit.
        let mut mismatched_access = items.clone();
        for item in &mut mismatched_access {
            if let ArchiveItem::Change { access, .. } = item {
                *access = Some(vec!["principal:human:ada".to_owned()]);
            }
        }
        let mut mismatch_iter = mismatched_access.into_iter().map(Ok);
        assert!(
            matches!(
                bad_admin.import(&mut mismatch_iter),
                Err(StoreError::Invalid(_))
            ),
            "import must reject a change whose access disagrees with its matching document"
        );

        // Graph item with rev past head must be rejected instead of clamped.
        let mut past_head = items.clone();
        past_head.push(ArchiveItem::Graph {
            origin: "notes/no-frac".to_owned(),
            rev: 99,
            contribution: json!({ "nodes": [], "edges": [] }),
        });
        // In canonical order (D253), so the case meets the check it names, not the order check.
        past_head.sort_by_key(ArchiveItem::sort_key);
        let mut past_iter = past_head.into_iter().map(Ok);
        assert!(
            matches!(
                bad_admin.import(&mut past_iter),
                Err(StoreError::Invalid(_))
            ),
            "import must reject a graph contribution whose rev exceeds max change rev"
        );

        // Delete change with missing `contentHash` (or mismatched access) must be rejected.
        let mut del_missing_hash = items.clone();
        del_missing_hash.retain(|i| !matches!(i, ArchiveItem::Document { .. }));
        del_missing_hash.push(ArchiveItem::Change {
            rev: 2,
            change: "delete".to_owned(),
            target: "notes/no-frac".to_owned(),
            content_hash: None,
            trace_id: Some("trace-del".to_owned()),
            at: "2026-11-30T10:00:05.000Z".to_owned(),
            access: Some(vec!["space".to_owned()]),
            principal: None,
        });
        del_missing_hash.sort_by_key(ArchiveItem::sort_key);
        let mut del_missing_iter = del_missing_hash.into_iter().map(Ok);
        assert!(
            matches!(
                bad_admin.import(&mut del_missing_iter),
                Err(StoreError::Invalid(_))
            ),
            "import must reject a delete change with missing contentHash"
        );

        let put_hash = items
            .iter()
            .find_map(|i| match i {
                ArchiveItem::Change { content_hash, .. } => content_hash.clone(),
                _ => None,
            })
            .expect("put hash");
        let mut del_bad_access = items;
        del_bad_access.retain(|i| !matches!(i, ArchiveItem::Document { .. }));
        del_bad_access.push(ArchiveItem::Change {
            rev: 2,
            change: "delete".to_owned(),
            target: "notes/no-frac".to_owned(),
            content_hash: Some(put_hash),
            trace_id: Some("trace-del".to_owned()),
            at: "2026-11-30T10:00:05.000Z".to_owned(),
            access: Some(vec!["principal:human:ada".to_owned()]),
            principal: None,
        });
        del_bad_access.sort_by_key(ArchiveItem::sort_key);
        let mut del_bad_access_iter = del_bad_access.into_iter().map(Ok);
        assert!(
            matches!(
                bad_admin.import(&mut del_bad_access_iter),
                Err(StoreError::Invalid(_))
            ),
            "import must reject a delete change whose access disagrees with the deleted document"
        );
    }

    // --- 3. Deterministic old-epoch replacement across doc, record, and graph ---
    {
        let (_schema, ctx) = mk_space("old-epoch-replace", 0x75);
        let docs = PgDocumentStore::new(ctx.clone());
        let graph = PgGraphStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx.clone());

        docs.put_document(
            test_doc("notes/rot", &["space"], "ep1", "2026-11-30T10:00:00.000Z"),
            Expect::Absent,
        )
        .expect("put doc ep1");
        docs.put_record(
            "plug",
            "note",
            "rec-rot",
            json!({ "ep": 1 }),
            test_envelope(&["space"], "2026-11-30T10:00:01.000Z"),
            Expect::Absent,
        )
        .expect("put rec ep1");
        let head = docs.head().expect("head ep1");
        graph
            .apply(
                GraphBatch {
                    entries: vec![(
                        "notes/rot".to_owned(),
                        Some(DocGraph {
                            nodes: vec![Node {
                                id: "doc:rot".to_owned(),
                                kind: "document".to_owned(),
                                label: "E1".to_owned(),
                            }],
                            edges: vec![],
                        }),
                    )],
                },
                head,
            )
            .expect("graph ep1");

        // Advance to epoch 2, then replace doc, record, and graph BEFORE running rotate_step.
        let ep2 = ctx.key_admin().begin_epoch_now().expect("begin ep2");
        assert_eq!(ep2, 2);

        docs.put_document(
            test_doc("notes/rot", &["space"], "ep2", "2026-11-30T10:00:02.000Z"),
            Expect::Any,
        )
        .expect("replace doc in ep2");
        docs.put_record(
            "plug",
            "note",
            "rec-rot",
            json!({ "ep": 2 }),
            test_envelope(&["space"], "2026-11-30T10:00:03.000Z"),
            Expect::Any,
        )
        .expect("replace rec in ep2");
        let head2 = docs.head().expect("head ep2");
        graph
            .apply(
                GraphBatch {
                    entries: vec![(
                        "notes/rot".to_owned(),
                        Some(DocGraph {
                            nodes: vec![Node {
                                id: "doc:rot".to_owned(),
                                kind: "document".to_owned(),
                                label: "E2".to_owned(),
                            }],
                            edges: vec![],
                        }),
                    )],
                },
                head2,
            )
            .expect("replace graph in ep2");

        // Rotate remaining epoch-1 rows (such as historical change rows) to completion, then
        // destroy epoch 1: zero PK collisions and exact reads remain.
        for _ in 0..8 {
            let step = ctx.key_admin().rotate_step(256).expect("rotate_step");
            if step.remaining_rows == 0 {
                break;
            }
        }
        ctx.key_admin().destroy_epoch(1).expect("destroy epoch 1");
        assert!(admin.check().expect("check after replace+rotate").healthy());
        let doc = docs
            .get_document("notes/rot", &everyone)
            .expect("get doc")
            .expect("doc present");
        assert_eq!(doc.write.bytes, b"ep2");
        let rec = docs
            .get_record("plug", "note", "rec-rot", &everyone)
            .expect("get rec")
            .expect("rec present");
        assert_eq!(rec.body, json!({ "ep": 2 }));
        let sub = graph.subgraph(&everyone).expect("sub");
        assert_eq!(sub.nodes.len(), 1);
        assert_eq!(sub.nodes[0].label, "E2");
    }

    // --- 4. Export vs retire coordination: retire blocks while export streams, then fails new ---
    {
        let (_schema, ctx) = mk_space("export-retire", 0x76);
        let docs = PgDocumentStore::new(ctx.clone());
        let admin = PgSpaceAdmin::new(ctx.clone());

        docs.put_document(
            test_doc("notes/e1", &["space"], "one", "2026-11-30T10:00:00.000Z"),
            Expect::Absent,
        )
        .expect("put e1");
        docs.put_document(
            test_doc("notes/e2", &["space"], "two", "2026-11-30T10:00:01.000Z"),
            Expect::Absent,
        )
        .expect("put e2");

        let snap_drop = admin.snapshot().expect("snap_drop");
        let snap1 = admin.snapshot().expect("snap1");
        let snap2 = admin.snapshot().expect("snap2");

        // (a) If the lease session disconnects while a slow sink is paused, export fails closed
        //     with `Unavailable` before delivering the next item.
        {
            let (drop_entered_tx, drop_entered_rx) = mpsc::channel();
            let (drop_release_tx, drop_release_rx) = mpsc::channel();
            let drop_handle = std::thread::spawn(move || {
                let mut count = 0usize;
                let res = snap_drop.export(&mut |_item| {
                    count += 1;
                    if count == 1 {
                        drop_entered_tx.send(()).expect("signal drop entered");
                        drop_release_rx.recv().expect("wait drop release");
                    }
                    Ok(())
                });
                (res, count)
            });

            drop_entered_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("drop export enters sink");
            run_superuser_sql(
                &psql_bin,
                &content_su,
                "SELECT pg_catalog.pg_terminate_backend(pid) \
                 FROM pg_catalog.pg_locks \
                 WHERE locktype OPERATOR(pg_catalog.=) 'advisory' \
                   AND mode OPERATOR(pg_catalog.=) 'ShareLock' \
                   AND granted",
            )
            .expect("terminate export lease session");
            drop_release_tx.send(()).expect("release drop export");
            let (drop_res, drop_count) = drop_handle.join().expect("join drop export");
            assert!(
                matches!(drop_res, Err(StoreError::Unavailable { .. })),
                "export must fail closed with Unavailable if its lease connection closes (got {drop_res:?})"
            );
            assert_eq!(
                drop_count, 1,
                "export must not deliver any further items after lease loss"
            );
        }

        // (b) While an export holds a live shared lease, `retire()` waits until export finishes;
        //     any snapshot exported after `retire()` fails closed with `Retired`.

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let export_handle = std::thread::spawn(move || {
            let mut count = 0usize;
            let mut signalled = false;
            let res = snap1.export(&mut |_item| {
                count += 1;
                if !signalled {
                    signalled = true;
                    entered_tx.send(()).expect("signal entered");
                    release_rx.recv().expect("wait release");
                }
                Ok(())
            });
            (res, count)
        });

        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("export enters sink");

        let (retire_tx, retire_rx) = mpsc::channel();
        let admin_for_retire = PgSpaceAdmin::new(ctx.clone());
        let retire_handle = std::thread::spawn(move || {
            let res = admin_for_retire.retire(RetiredMark {
                move_id: "mv-export-race".to_owned(),
                target_backend: "other".to_owned(),
                retired_at: "2026-11-30T10:10:00.000Z".to_owned(),
                completed: false,
            });
            let _ = retire_tx.send(res);
        });

        assert!(
            matches!(
                retire_rx.recv_timeout(Duration::from_millis(250)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ),
            "retire must wait for an in-flight snapshot export to finish"
        );

        release_tx.send(()).expect("release export");
        let (export_res, exported_count) = export_handle.join().expect("join export");
        export_res.expect("in-flight export completes cleanly before retire");
        assert!(exported_count >= 4);

        retire_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("retire completes")
            .expect("retire ok");
        retire_handle.join().expect("join retire");

        let post_retire = snap2.export(&mut |_| Ok(()));
        assert!(
            matches!(post_retire, Err(StoreError::Retired { .. })),
            "snapshot export started after retire must fail with Retired (got {post_retire:?})"
        );
    }

    // --- 5. Live reopen fails closed with `EpochMissing` if the live epoch key is gone ---
    {
        let (schema, ctx) = mk_space("reopen-missing-key", 0x77);
        let admin = PgSpaceAdmin::new(ctx.clone());
        admin.open_and_roll_forward().expect("live open ok");

        run_superuser_sql(
            &psql_bin,
            &keyring_su,
            &format!(
                "DELETE FROM umbel_keyring.epoch_keys \
                 WHERE backend_id OPERATOR(pg_catalog.=) 'main' \
                   AND schema_name OPERATOR(pg_catalog.=) '{}'; \
                 UPDATE umbel_keyring.state SET generation = generation OPERATOR(pg_catalog.+) 1 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                schema.as_str()
            ),
        )
        .expect("delete live epoch key from keyring");

        let err = admin.open_and_roll_forward();
        assert!(
            matches!(err, Err(StoreError::EpochMissing { epoch: 1, .. })),
            "open_and_roll_forward on live space with missing epoch key must return EpochMissing (got {err:?})"
        );
    }
}

// === Step 4e (#3310): SoftHSM open serialization regression ===

/// Kills and reaps an uncollected child process on drop so unwinding assertions never leave live
/// children talking to PostgreSQL clusters during fixture teardown.
struct ChildGuard {
    id: &'static str,
    child: Option<std::process::Child>,
}

impl ChildGuard {
    fn new(id: &'static str, child: std::process::Child) -> Self {
        Self {
            id,
            child: Some(child),
        }
    }

    fn take_stdin(&mut self) -> Option<std::process::ChildStdin> {
        self.child.as_mut().and_then(|c| c.stdin.take())
    }

    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child
            .as_mut()
            .expect("child already collected")
            .try_wait()
    }

    fn collect_output(mut self) -> std::process::Output {
        self.child
            .take()
            .expect("child already collected")
            .wait_with_output()
            .expect("collect child output")
    }

    fn wait_with_output_bounded(mut self, timeout: Duration) -> std::process::Output {
        let deadline = Instant::now() + timeout;
        loop {
            match self.try_wait().expect("try_wait child") {
                Some(_) => return self.collect_output(),
                None if Instant::now() >= deadline => {
                    panic!(
                        "writer_child `{}` did not exit within {}s",
                        self.id,
                        timeout.as_secs()
                    );
                }
                None => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Regression test for the multi-process SoftHSMv2 2.6.1 `C_Login` / `token.object` race observed
/// in `memory_concurrency::two_processes_write_densely` (CI job 142442444623):
/// 1. Proves `softhsm-open.lock` actively serializes `Pkcs11KeyService::open` across processes by
///    requiring the spawned `writer_child` to acknowledge `try_lock() -> WouldBlock` while the
///    parent holds the lock, remain blocked until release, and then exit cleanly within a bound.
/// 2. Spawns 6 concurrent `writer_child` processes against the same SoftHSM token and PostgreSQL
///    clusters (3 dense memory writers + 3 concurrent openers) and verifies all 6 open cleanly and
///    produce dense, distinct revisions.
#[test]
fn concurrent_writer_children_serialize_softhsm_open_and_write_densely() {
    run_with_isolated_softhsm(
        "conformance::concurrent_writer_children_serialize_softhsm_open_and_write_densely",
        |_svc| {
            let content_cluster = PgCluster::start().expect("content cluster");
            let keyring_cluster = PgCluster::start().expect("keyring cluster");
            let (_content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
            let (_keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);
            migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
            migrate_keyring(&keyring_admin, keyring_cluster.runtime().user())
                .expect("migrate_keyring");

            let secrets_dir = tempfile::tempdir().expect("secrets dir");
            let content_pw = secrets_dir.path().join("content.pw");
            let content_su_pw = secrets_dir.path().join("content-su.pw");
            let keyring_pw = secrets_dir.path().join("keyring.pw");
            write_secret_file(&content_pw, content_cluster.runtime().password());
            write_secret_file(&content_su_pw, content_cluster.superuser().password());
            write_secret_file(&keyring_pw, keyring_cluster.runtime().password());

            let schema = SchemaName::for_space(&[0x55u8; 32], "softhsm-open-lock");
            migrate_space(
                &content_admin,
                &schema,
                content_cluster.runtime().user(),
                "st-softhsm-open-lock",
            )
            .expect("migrate_space");

            let space_dir = tempfile::tempdir().expect("space dir");
            let desc = SpaceDescriptor {
                backend_id: "main".to_owned(),
                space_id: umbel_store::conformance::SPACE.to_owned(),
                schema_name: schema.as_str().to_owned(),
                content: ClusterRef {
                    host: content_cluster.host().to_owned(),
                    port: content_cluster.port(),
                    database: content_cluster.database().to_owned(),
                    user: content_cluster.runtime().user().to_owned(),
                    password_file: content_pw,
                    ca_file: content_cluster.tls().ca_file().to_path_buf(),
                },
                content_superuser: ClusterRef {
                    host: content_cluster.host().to_owned(),
                    port: content_cluster.port(),
                    database: content_cluster.database().to_owned(),
                    user: content_cluster.superuser().user().to_owned(),
                    password_file: content_su_pw,
                    ca_file: content_cluster.tls().ca_file().to_path_buf(),
                },
                psql_bin: content_cluster.binaries().psql().to_path_buf(),
                keyring: ClusterRef {
                    host: keyring_cluster.host().to_owned(),
                    port: keyring_cluster.port(),
                    database: keyring_cluster.database().to_owned(),
                    user: keyring_cluster.runtime().user().to_owned(),
                    password_file: keyring_pw,
                    ca_file: keyring_cluster.tls().ca_file().to_path_buf(),
                },
                pkcs11_module: PathBuf::from(std::env::var_os(ENV_SOFTHSM_MODULE).unwrap()),
                pkcs11_label: std::env::var(ENV_SOFTHSM_LABEL).unwrap(),
                pkcs11_pin_file: PathBuf::from(std::env::var_os(ENV_SOFTHSM_PIN_FILE).unwrap()),
            };
            fs::write(
                space_dir.path().join(SPACE_META_FILE),
                serde_json::to_vec(&desc).unwrap(),
            )
            .expect("write descriptor");
            let init_ctx = open_context(&desc).expect("init ctx");
            init_ctx.key_admin().initialize_epoch().expect("init epoch");
            drop(init_ctx);

            let parent_stores = build_stores_from_dir(space_dir.path()).expect("parent stores");
            let memory = parent_stores.memory.as_ref().expect("memory store");
            let seed_entry = samples::memory_entry(
                1,
                "human:ada",
                &["principal:human:ada"],
                "seed",
                "provisions space",
            );
            memory
                .write(samples::memory_batch(samples::MEMORY_AT, vec![seed_entry]))
                .expect("seed write");

            let spawn_mem_child = |id: &'static str, count: usize, sync_dir: Option<&Path>| {
                let mut cmd = spawn_writer_child(space_dir.path());
                cmd.env(ENV_ID, id)
                    .env(ENV_COUNT, count.to_string())
                    .env(ENV_KIND, "memory")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                if let Some(dir) = sync_dir {
                    cmd.env(ENV_SOFTHSM_LOCK_SYNC_DIR, dir);
                }
                ChildGuard::new(id, cmd.spawn().expect("spawn writer child"))
            };

            let wait_for_marker = |child: &mut ChildGuard, marker: &Path, label: &str| {
                let deadline = Instant::now() + Duration::from_secs(15);
                loop {
                    if marker.exists() {
                        return;
                    }
                    if let Some(status) = child.try_wait().expect("try_wait child") {
                        panic!(
                            "writer_child `{}` exited ({status}) before signaling `{label}`",
                            child.id
                        );
                    }
                    assert!(
                        Instant::now() < deadline,
                        "timed out waiting for writer_child `{}` to signal `{label}`",
                        child.id
                    );
                    std::thread::sleep(Duration::from_millis(10));
                }
            };

            // 1. Deterministic mutual-exclusion proof for `softhsm-open.lock`:
            //    (a) Parent holds the lock; child hits `try_lock() -> WouldBlock` and signals
            //        `waiting` without signaling `acquired`.
            //    (b) Parent releases its lock; child finishes `lock_file.lock()`, signals
            //        `acquired`, and pauses immediately before `Pkcs11KeyService::open`.
            //    (c) While child is paused immediately before `Pkcs11KeyService::open`, parent
            //        independently proves `try_lock()` returns `WouldBlock` (child owns the lock).
            //    (d) Parent signals `release`, verifies bounded clean exit, and confirms the lock
            //        is free again after `open_pkcs11_serialized` drops it.
            let sync_dir = tempfile::tempdir().expect("sync dir");
            let waiting_marker = sync_dir.path().join("waiting");
            let acquired_marker = sync_dir.path().join("acquired");
            let release_marker = sync_dir.path().join("release");

            let lock_file =
                acquire_softhsm_open_lock(&desc.pkcs11_pin_file).expect("acquire parent lock");
            let mut blocked = spawn_mem_child("blocked", 0, Some(sync_dir.path()));
            writeln!(blocked.take_stdin().unwrap(), "start").expect("start blocked");
            wait_for_marker(&mut blocked, &waiting_marker, "waiting");
            assert!(
                !acquired_marker.exists(),
                "writer_child reached Pkcs11KeyService::open while parent still held softhsm-open.lock"
            );
            drop(lock_file);

            wait_for_marker(&mut blocked, &acquired_marker, "acquired");
            let (_probe_path, probe_file) =
                open_softhsm_lock_file(&desc.pkcs11_pin_file).expect("open probe lock file");
            assert!(
                matches!(probe_file.try_lock(), Err(fs::TryLockError::WouldBlock)),
                "parent try_lock succeeded while writer_child should own softhsm-open.lock across Pkcs11KeyService::open"
            );
            drop(probe_file);

            write_atomic_marker(&release_marker).expect("write release marker");
            let blocked_out = blocked.wait_with_output_bounded(Duration::from_secs(15));
            assert!(
                blocked_out.status.success(),
                "blocked child failed after release ({}):\nstdout:\n{}\nstderr:\n{}",
                blocked_out.status,
                String::from_utf8_lossy(&blocked_out.stdout),
                String::from_utf8_lossy(&blocked_out.stderr),
            );
            let (_after_path, after_file) =
                open_softhsm_lock_file(&desc.pkcs11_pin_file).expect("open post-exit lock file");
            after_file
                .try_lock()
                .expect("softhsm-open.lock must be free after child completes");
            drop(after_file);

            // 2. Six concurrent children (3 writers with disjoint ids + 3 concurrent openers) all
            //    open cleanly against the shared SoftHSM token and produce dense revisions 2..=31.
            let specs = [
                ("a", 10usize),
                ("b", 10),
                ("c", 10),
                ("d", 0),
                ("e", 0),
                ("f", 0),
            ];
            let mut children: Vec<ChildGuard> = specs
                .iter()
                .map(|(id, count)| spawn_mem_child(id, *count, None))
                .collect();
            for child in &mut children {
                writeln!(child.take_stdin().unwrap(), "start").expect("start child");
            }
            let mut wrote_revs = BTreeSet::new();
            for child in children {
                let id = child.id;
                let out = child.wait_with_output_bounded(Duration::from_secs(30));
                let stdout = String::from_utf8_lossy(&out.stdout);
                assert!(
                    out.status.success(),
                    "concurrent child `{id}` failed ({}):\nstdout:\n{stdout}\nstderr:\n{}",
                    out.status,
                    String::from_utf8_lossy(&out.stderr),
                );
                for line in stdout.lines().filter_map(|l| l.strip_prefix(WROTE_PREFIX)) {
                    let rev: u64 = line
                        .split_whitespace()
                        .next()
                        .and_then(|s| s.parse().ok())
                        .expect("parse wrote rev");
                    assert!(
                        wrote_revs.insert(rev),
                        "duplicate revision {rev} from child `{id}`"
                    );
                }
            }
            let expected: Vec<u64> = (2..=31).collect();
            let actual: Vec<u64> = wrote_revs.into_iter().collect();
            assert_eq!(actual, expected, "revisions must be dense across children");
            assert_eq!(memory.head().expect("memory head"), 31);
        },
    );
}

#[test]
fn pg_list_documents_returns_stale_fields_without_reading_sealed_body() {
    use umbel_store::{ByAt, Status, Tier, Verification};

    let env = crate::pair::PgTestEnv::start();
    let cache_dir = tempfile::tempdir().expect("pg cache");
    let ctx = env.provision_space("main", cache_dir.path());
    let pg = PgDocumentStore::new(ctx.clone());

    let mut public_doc = samples::document("handbook/public", &["space"], "body bytes", "t1");
    public_doc.status = Status::Deprecated;
    public_doc.stale_after = Some("2028-01-01T00:00:00+02:00".to_owned());
    public_doc.superseded_by = Some("handbook/next".to_owned());
    public_doc.verification = Verification {
        tier: Tier::Human,
        last: Some(ByAt {
            by: "human:ada".to_owned(),
            at: "2026-01-01T00:00:00Z".to_owned(),
        }),
        count: 1,
    };
    let public_meta = pg.put_document(public_doc, Expect::Any).expect("put pg");

    let mut secret_doc = samples::document("handbook/secret", &["group:platform"], "secret", "t1");
    secret_doc.stale_after = Some("2025-01-01T00:00:00Z".to_owned());
    let secret_meta = pg.put_document(secret_doc, Expect::Any).expect("put pg");

    let outsider = ReaderFilter::tokens(["space"]).expect("outsider");
    assert_eq!(
        pg.list_documents(&ListQuery::all(50), &outsider)
            .expect("list outsider")
            .items,
        vec![public_meta.clone()]
    );

    let member = ReaderFilter::tokens(["space", "group:platform"]).expect("member");

    // Flipping a byte in `sealed_body` proves `list_documents` reads only metadata and never
    // decrypts `sealed_body`, while `get_document` still detects the body tamper.
    let schema = ctx.schema().as_str().to_owned();
    let sql = format!(
        "UPDATE {schema}.documents \
         SET sealed_body = set_byte(sealed_body, octet_length(sealed_body) - 1, \
                                    get_byte(sealed_body, octet_length(sealed_body) - 1) # 1)"
    );
    let superuser = ClusterRef {
        host: env.content_cluster.host().to_owned(),
        port: env.content_cluster.port(),
        database: env.content_cluster.database().to_owned(),
        user: env.content_cluster.superuser().user().to_owned(),
        password_file: env
            .content_cluster
            .superuser()
            .password_file()
            .to_path_buf(),
        ca_file: env.content_cluster.tls().ca_file().to_path_buf(),
    };
    run_superuser_sql(env.content_cluster.binaries().psql(), &superuser, &sql)
        .expect("tamper sealed_body");

    let listed_after_body_tamper = pg
        .list_documents(&ListQuery::all(50), &member)
        .expect("list_documents must not read sealed_body");
    assert_eq!(
        listed_after_body_tamper.items,
        vec![public_meta, secret_meta]
    );

    let err = pg
        .get_document("handbook/public", &member)
        .expect_err("get_document must fail on tampered sealed_body");
    assert!(matches!(err, StoreError::Corrupt(_)), "{err:?}");
}

#[test]
fn pg_documents_exist_verifies_id_integrity_without_reading_body_or_meta() {
    use umbel_store::MAX_DOC_EXISTS_LOOKUP;

    let env = crate::pair::PgTestEnv::start();
    let cache_dir = tempfile::tempdir().expect("pg cache");
    let ctx = env.provision_space("main", cache_dir.path());
    let pg = PgDocumentStore::new(ctx.clone());

    pg.put_document(
        samples::document("handbook/public", &["space"], "public body", "t1"),
        Expect::Any,
    )
    .expect("put public");
    pg.put_document(
        samples::document("handbook/secret", &["group:platform"], "secret body", "t1"),
        Expect::Any,
    )
    .expect("put secret");

    let outsider = ReaderFilter::tokens(["space"]).expect("outsider");
    let member = ReaderFilter::tokens(["space", "group:platform"]).expect("member");
    let empty_reader = ReaderFilter::tokens(std::iter::empty::<&str>()).expect("empty reader");
    let ids = vec![
        "handbook/public".to_owned(),
        "handbook/secret".to_owned(),
        "handbook/missing".to_owned(),
        "handbook/public".to_owned(),
    ];

    assert_eq!(
        pg.documents_exist(&ids, &outsider).expect("outsider"),
        BTreeSet::from(["handbook/public".to_owned()])
    );
    assert_eq!(
        pg.documents_exist(&ids, &member).expect("member"),
        BTreeSet::from(["handbook/public".to_owned(), "handbook/secret".to_owned()])
    );
    assert_eq!(
        pg.documents_exist(&ids, &ReaderFilter::derivation())
            .expect("derivation"),
        BTreeSet::from(["handbook/public".to_owned(), "handbook/secret".to_owned()])
    );
    assert!(
        pg.documents_exist(&ids, &empty_reader)
            .expect("empty reader")
            .is_empty()
    );
    assert!(
        pg.documents_exist(&[], &member)
            .expect("empty ids")
            .is_empty()
    );

    let too_many: Vec<String> = (0..=MAX_DOC_EXISTS_LOOKUP)
        .map(|i| format!("handbook/d-{i}"))
        .collect();
    assert!(matches!(
        pg.documents_exist(&too_many, &member),
        Err(StoreError::Invalid(_))
    ));

    let schema = ctx.schema().as_str().to_owned();
    let superuser = ClusterRef {
        host: env.content_cluster.host().to_owned(),
        port: env.content_cluster.port(),
        database: env.content_cluster.database().to_owned(),
        user: env.content_cluster.superuser().user().to_owned(),
        password_file: env
            .content_cluster
            .superuser()
            .password_file()
            .to_path_buf(),
        ca_file: env.content_cluster.tls().ca_file().to_path_buf(),
    };
    let run_sql = |sql: &str| {
        run_superuser_sql(env.content_cluster.binaries().psql(), &superuser, sql)
            .expect("superuser tamper sql");
    };

    // 1. Flipping a byte in BOTH `sealed_body` and `sealed_meta` proves `documents_exist` never
    //    reads or decrypts body or metadata payloads, while `get_document` still detects tamper.
    let flip_body_and_meta = format!(
        "UPDATE {schema}.documents \
         SET sealed_body = set_byte(sealed_body, octet_length(sealed_body) - 1, \
                                    get_byte(sealed_body, octet_length(sealed_body) - 1) # 1), \
             sealed_meta = set_byte(sealed_meta, octet_length(sealed_meta) - 1, \
                                    get_byte(sealed_meta, octet_length(sealed_meta) - 1) # 1)"
    );
    run_sql(&flip_body_and_meta);
    assert_eq!(
        pg.documents_exist(&ids, &member)
            .expect("documents_exist must not read sealed_body or sealed_meta"),
        BTreeSet::from(["handbook/public".to_owned(), "handbook/secret".to_owned()])
    );
    assert!(matches!(
        pg.get_document("handbook/public", &member),
        Err(StoreError::Corrupt(_))
    ));
    // Restore body and meta cleanly (XOR is self-inverse).
    run_sql(&flip_body_and_meta);

    // 2. Flipping a byte in `sealed_id` MUST fail closed with `StoreError::Corrupt`.
    let flip_sealed_id = format!(
        "UPDATE {schema}.documents \
         SET sealed_id = set_byte(sealed_id, octet_length(sealed_id) - 1, \
                                  get_byte(sealed_id, octet_length(sealed_id) - 1) # 1)"
    );
    run_sql(&flip_sealed_id);
    assert!(matches!(
        pg.documents_exist(&["handbook/public".to_owned()], &outsider),
        Err(StoreError::Corrupt(_))
    ));
    run_sql(&flip_sealed_id);

    // 3. Flipping a byte in `sealed_mirror` MUST fail closed with `StoreError::Corrupt`.
    let flip_sealed_mirror = format!(
        "UPDATE {schema}.documents \
         SET sealed_mirror = set_byte(sealed_mirror, octet_length(sealed_mirror) - 1, \
                                      get_byte(sealed_mirror, octet_length(sealed_mirror) - 1) # 1)"
    );
    run_sql(&flip_sealed_mirror);
    assert!(matches!(
        pg.documents_exist(&["handbook/public".to_owned()], &outsider),
        Err(StoreError::Corrupt(_))
    ));
    run_sql(&flip_sealed_mirror);

    // 4. Widening plain `access` in SQL (copying `handbook/public`'s access array onto
    //    `handbook/secret` without updating `sealed_mirror`) MUST fail closed with `Corrupt`.
    let widen_access = format!(
        "UPDATE {schema}.documents AS dst \
         SET access = src.access \
         FROM {schema}.documents AS src \
         WHERE dst.rev = 2 AND src.rev = 1"
    );
    run_sql(&widen_access);
    assert!(matches!(
        pg.documents_exist(&["handbook/secret".to_owned()], &outsider),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn pg_documents_meta_verifies_integrity_without_reading_body_or_scanning_collection() {
    use std::collections::BTreeMap;
    use umbel_store::MAX_DOC_META_LOOKUP;

    let env = crate::pair::PgTestEnv::start();
    let cache_dir = tempfile::tempdir().expect("pg cache");
    let ctx = env.provision_space("main", cache_dir.path());
    let pg = PgDocumentStore::new(ctx.clone());

    let public_meta = pg
        .put_document(
            samples::document("handbook/public", &["space"], "public body", "t1"),
            Expect::Any,
        )
        .expect("put public");
    let secret_meta = pg
        .put_document(
            samples::document("handbook/secret", &["group:platform"], "secret body", "t1"),
            Expect::Any,
        )
        .expect("put secret");
    // Extra document in the same collection; `documents_meta` must never scan the collection.
    pg.put_document(
        samples::document("handbook/extra", &["space"], "extra body", "t1"),
        Expect::Any,
    )
    .expect("put extra");

    let outsider = ReaderFilter::tokens(["space"]).expect("outsider");
    let member = ReaderFilter::tokens(["space", "group:platform"]).expect("member");
    let empty_reader = ReaderFilter::tokens(std::iter::empty::<&str>()).expect("empty reader");
    let ids = vec![
        "handbook/public".to_owned(),
        "handbook/secret".to_owned(),
        "handbook/missing".to_owned(),
        "handbook/public".to_owned(),
    ];

    let cache_hits_before = ctx.id_cache().hits();
    let cache_misses_before = ctx.id_cache().misses();

    assert_eq!(
        pg.documents_meta(&ids, &outsider).expect("outsider"),
        BTreeMap::from([("handbook/public".to_owned(), public_meta.clone())])
    );
    assert_eq!(
        pg.documents_meta(&ids, &member).expect("member"),
        BTreeMap::from([
            ("handbook/public".to_owned(), public_meta.clone()),
            ("handbook/secret".to_owned(), secret_meta.clone()),
        ])
    );
    assert_eq!(
        pg.documents_meta(&ids, &ReaderFilter::derivation())
            .expect("derivation"),
        BTreeMap::from([
            ("handbook/public".to_owned(), public_meta.clone()),
            ("handbook/secret".to_owned(), secret_meta.clone()),
        ])
    );
    assert!(
        pg.documents_meta(&ids, &empty_reader)
            .expect("empty reader")
            .is_empty()
    );
    assert!(
        pg.documents_meta(&[], &member)
            .expect("empty ids")
            .is_empty()
    );

    // `documents_meta` must look up exact `id_lookup` values directly and never touch `id_cache`
    // or trigger a full-collection ID scan even immediately after a write.
    assert_eq!(ctx.id_cache().hits(), cache_hits_before);
    assert_eq!(ctx.id_cache().misses(), cache_misses_before);

    let too_many: Vec<String> = (0..=MAX_DOC_META_LOOKUP)
        .map(|i| format!("handbook/d-{i}"))
        .collect();
    assert!(matches!(
        pg.documents_meta(&too_many, &member),
        Err(StoreError::Invalid(_))
    ));

    let schema = ctx.schema().as_str().to_owned();
    let superuser = ClusterRef {
        host: env.content_cluster.host().to_owned(),
        port: env.content_cluster.port(),
        database: env.content_cluster.database().to_owned(),
        user: env.content_cluster.superuser().user().to_owned(),
        password_file: env
            .content_cluster
            .superuser()
            .password_file()
            .to_path_buf(),
        ca_file: env.content_cluster.tls().ca_file().to_path_buf(),
    };
    let run_sql = |sql: &str| {
        run_superuser_sql(env.content_cluster.binaries().psql(), &superuser, sql)
            .expect("superuser tamper sql");
    };

    // 1. Flipping a byte in `sealed_body` ONLY proves `documents_meta` never reads or decrypts
    //    document bodies, while `get_document` still detects body tamper.
    let flip_body = format!(
        "UPDATE {schema}.documents \
         SET sealed_body = set_byte(sealed_body, octet_length(sealed_body) - 1, \
                                    get_byte(sealed_body, octet_length(sealed_body) - 1) # 1)"
    );
    run_sql(&flip_body);
    assert_eq!(
        pg.documents_meta(&ids, &member)
            .expect("documents_meta must not read sealed_body"),
        BTreeMap::from([
            ("handbook/public".to_owned(), public_meta),
            ("handbook/secret".to_owned(), secret_meta),
        ])
    );
    assert!(matches!(
        pg.get_document("handbook/public", &member),
        Err(StoreError::Corrupt(_))
    ));
    run_sql(&flip_body);

    // 2. Flipping a byte in `sealed_meta` MUST fail closed with `StoreError::Corrupt`.
    let flip_meta = format!(
        "UPDATE {schema}.documents \
         SET sealed_meta = set_byte(sealed_meta, octet_length(sealed_meta) - 1, \
                                    get_byte(sealed_meta, octet_length(sealed_meta) - 1) # 1)"
    );
    run_sql(&flip_meta);
    assert!(matches!(
        pg.documents_meta(&["handbook/public".to_owned()], &outsider),
        Err(StoreError::Corrupt(_))
    ));
    run_sql(&flip_meta);

    // 3. Flipping a byte in `sealed_id` MUST fail closed with `StoreError::Corrupt`.
    let flip_sealed_id = format!(
        "UPDATE {schema}.documents \
         SET sealed_id = set_byte(sealed_id, octet_length(sealed_id) - 1, \
                                  get_byte(sealed_id, octet_length(sealed_id) - 1) # 1)"
    );
    run_sql(&flip_sealed_id);
    assert!(matches!(
        pg.documents_meta(&["handbook/public".to_owned()], &outsider),
        Err(StoreError::Corrupt(_))
    ));
    run_sql(&flip_sealed_id);

    // 4. Flipping a byte in `sealed_mirror` MUST fail closed with `StoreError::Corrupt`.
    let flip_sealed_mirror = format!(
        "UPDATE {schema}.documents \
         SET sealed_mirror = set_byte(sealed_mirror, octet_length(sealed_mirror) - 1, \
                                      get_byte(sealed_mirror, octet_length(sealed_mirror) - 1) # 1)"
    );
    run_sql(&flip_sealed_mirror);
    assert!(matches!(
        pg.documents_meta(&["handbook/public".to_owned()], &outsider),
        Err(StoreError::Corrupt(_))
    ));
    run_sql(&flip_sealed_mirror);

    // 5. Widening plain `access` in SQL without updating `sealed_mirror` MUST fail closed.
    let widen_access = format!(
        "UPDATE {schema}.documents AS dst \
         SET access = src.access \
         FROM {schema}.documents AS src \
         WHERE dst.rev = 2 AND src.rev = 1"
    );
    run_sql(&widen_access);
    assert!(matches!(
        pg.documents_meta(&["handbook/secret".to_owned()], &outsider),
        Err(StoreError::Corrupt(_))
    ));
}
