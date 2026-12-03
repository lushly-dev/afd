//! PostgreSQL backend runtime hub, keyring/PKCS#11 wiring, `store-init`, and `serve` startup
//! checks (phase 6 specification, sections 4.2, 4.7, 4.10, 4.11 and 7.1; D138, D149, D235).

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use umbel_store::StoreError;
use umbel_store::conformance::CertificationScope;
use umbel_store_postgres::{
    ATTEST_KEY, FilesKeyring, InstanceCacheRoot, KeyService, KeyServiceDescriptor, Keyring,
    KeyringBackend, KeyringSeparationReport, MigrationStatus, NAMING_KEY, PgAdminConnection,
    PgClock, PgConnectConfig, PgDocumentStore, PgEndpoint, PgGraphStore, PgIndex, PgKeyAdmin,
    PgMemoryStore, PgPool, PgReadOnlyIndex, PgRoleCredentials, PgSpaceAdmin, PgSpaceContext,
    PgStateContext, PgStateKeyAdmin, Pkcs11Config, Pkcs11KeyService, PostgresKeyring,
    SCHEMA_VERSION, STATE_LOOKUP_KEY, STATE_SPACE_NAME, SchemaName, SpaceEpochDiagnostics,
    check_schema_version, check_server_support, encode_hex, fill_random, inspect_space_epochs,
    migrate_keyring, migrate_meta, migrate_space, migrate_state, register_space, system_clock,
    today_utc,
};

use super::cert::{CertFailure, VerifiedCertification, verify_backend_certification};
use super::{CertError, erasure_horizon_value, read_secret, resolve_path};
use crate::host::HostError;
use crate::store::{SpaceStores, codes};
use crate::workspace::{
    BackendConfig, Config, Connection, Endpoint, KeyServiceConfig, KeyServiceKind, KeyringConfig,
    SpaceId, Workspace,
};

/// Build a runtime-role [`PgConnectConfig`] from a workspace [`Connection`] block.
pub(crate) fn runtime_connect_config(
    root: &Path,
    conn: &Connection,
    pool_size: u64,
    statement_timeout_ms: u64,
    lock_timeout_ms: u64,
    label: &str,
) -> Result<PgConnectConfig, StoreError> {
    let endpoint = to_pg_endpoint(&conn.endpoint);
    let creds = match &conn.password {
        Some(secret) => {
            let pw = read_secret(root, secret, &format!("{label}.password"))?;
            PgRoleCredentials::with_password(&conn.user, &*pw)
        }
        None => PgRoleCredentials::peer(&conn.user),
    };
    let mut cfg = PgConnectConfig::runtime(endpoint, &conn.database, creds)
        .with_pool_size(usize::try_from(pool_size).unwrap_or(16).clamp(1, 256))
        .with_statement_timeout_ms(statement_timeout_ms)
        .with_lock_timeout_ms(lock_timeout_ms);
    if let Some(ca) = &conn.ca_file {
        cfg = cfg.with_ca_file(resolve_path(root, ca));
    }
    Ok(cfg)
}

/// Build an admin-role [`PgConnectConfig`] from a workspace [`Connection`] block.
pub(crate) fn admin_connect_config(
    root: &Path,
    conn: &Connection,
    statement_timeout_ms: u64,
    lock_timeout_ms: u64,
    label: &str,
) -> Result<PgConnectConfig, StoreError> {
    let admin_user = conn.admin_user.as_deref().ok_or_else(|| {
        StoreError::Invalid(format!(
            "{label}.admin_user is required for schema operations (section 4.2)"
        ))
    })?;
    if admin_user == conn.user {
        return Err(StoreError::Invalid(format!(
            "{label}.admin_user must be distinct from runtime user `{}` (section 4.2)",
            conn.user
        )));
    }
    let endpoint = to_pg_endpoint(&conn.endpoint);
    let creds = match &conn.admin_password {
        Some(secret) => {
            let pw = read_secret(root, secret, &format!("{label}.admin_password"))?;
            PgRoleCredentials::with_password(admin_user, &*pw)
        }
        None => PgRoleCredentials::peer(admin_user),
    };
    let mut cfg = PgConnectConfig::admin(endpoint, &conn.database, creds)
        .with_statement_timeout_ms(statement_timeout_ms)
        .with_lock_timeout_ms(lock_timeout_ms);
    if let Some(ca) = &conn.ca_file {
        cfg = cfg.with_ca_file(resolve_path(root, ca));
    }
    Ok(cfg)
}

fn to_pg_endpoint(ep: &Endpoint) -> PgEndpoint {
    match ep {
        Endpoint::Tcp { host, port } => PgEndpoint::Tcp {
            host: host.clone(),
            port: *port,
        },
        Endpoint::Socket(dir) => PgEndpoint::Socket {
            dir: PathBuf::from(dir),
            port: None,
        },
    }
}

/// Serialize `Pkcs11KeyService::open` per `(module_path, token_label)` with an OS advisory lock
/// under `<workspace>/state/locks/` so multi-process certification and concurrent host starts
/// never trip SoftHSMv2 2.6.1's `token.object` `C_Login` flush race.
pub(crate) fn open_pkcs11_serialized(
    workspace_root: &Path,
    cfg: Pkcs11Config,
) -> Result<Pkcs11KeyService, StoreError> {
    let locks_dir = workspace_root.join("state").join("locks");
    create_dir_0700(&locks_dir)?;
    let mut hasher = Sha256::new();
    hasher.update(cfg.module_path.to_string_lossy().as_bytes());
    hasher.update(b"\0");
    hasher.update(cfg.token_label.as_bytes());
    let digest = hasher.finalize();
    let lock_path = locks_dir.join(format!("pkcs11-{}.lock", encode_hex(&digest[..8])));
    let lock_file = open_lock_file_0600(&lock_path)?;
    lock_file
        .lock()
        .map_err(|e| StoreError::Io(format!("lock {}: {e}", lock_path.display())))?;
    let res = Pkcs11KeyService::open(cfg).map_err(|e| e.to_store_error());
    drop(lock_file);
    res
}

fn create_dir_0700(dir: &Path) -> Result<(), StoreError> {
    fs::create_dir_all(dir)
        .map_err(|e| StoreError::Io(format!("create directory {}: {e}", dir.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn open_lock_file_0600(path: &Path) -> Result<File, StoreError> {
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
        .map_err(|e| StoreError::Io(format!("open lock {}: {e}", path.display())))
}

#[cfg(feature = "testkit")]
type TestKeyServiceMap = BTreeMap<(PathBuf, u64), Arc<umbel_store_postgres::TestKeyService>>;

/// Process-scoped `TestKeyService` cache keyed by `(canonical workspace root, deletion_delay_days)`
/// so multiple `Host`s in the same test process share one in-process test key service.
#[cfg(feature = "testkit")]
fn shared_test_key_service(
    root: &Path,
    deletion_delay_days: u64,
) -> Arc<umbel_store_postgres::TestKeyService> {
    use std::sync::OnceLock;
    static SERVICES: OnceLock<Mutex<TestKeyServiceMap>> = OnceLock::new();
    let canonical = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let map = SERVICES.get_or_init(|| Mutex::new(BTreeMap::new()));
    let mut guard = map
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    Arc::clone(
        guard
            .entry((canonical, deletion_delay_days))
            .or_insert_with(|| {
                Arc::new(
                    umbel_store_postgres::TestKeyService::with_deletion_delay_days(
                        deletion_delay_days,
                    ),
                )
            }),
    )
}

/// Open the configured [`KeyService`] for `[keyring.key_service]`.
pub(crate) fn open_key_service(
    root: &Path,
    cfg: &KeyServiceConfig,
) -> Result<Arc<dyn KeyService>, StoreError> {
    match cfg.kind {
        KeyServiceKind::Pkcs11 => {
            let module = cfg.module.as_deref().ok_or_else(|| {
                StoreError::Invalid("keyring.key_service.module is required".to_owned())
            })?;
            let token_label = cfg.token_label.as_deref().ok_or_else(|| {
                StoreError::Invalid("keyring.key_service.token_label is required".to_owned())
            })?;
            let pin_secret = cfg.pin.as_ref().ok_or_else(|| {
                StoreError::Invalid(
                    "keyring.key_service.pin_file or pin_env is required".to_owned(),
                )
            })?;
            let pin = read_secret(root, pin_secret, "keyring.key_service.pin")?;
            let pkcs_cfg = Pkcs11Config {
                module_path: resolve_path(root, module),
                token_label: token_label.to_owned(),
                pin,
                deletion_delay_days: cfg.deletion_delay_days,
            };
            Ok(Arc::new(open_pkcs11_serialized(root, pkcs_cfg)?))
        }
        KeyServiceKind::Test => {
            #[cfg(feature = "testkit")]
            {
                Ok(shared_test_key_service(root, cfg.deletion_delay_days))
            }
            #[cfg(not(feature = "testkit"))]
            {
                Err(StoreError::Invalid(
                    "keyring.key_service.kind = \"test\" is only available in testkit builds"
                        .to_owned(),
                ))
            }
        }
    }
}

/// Opened keyring bundle with optional PostgreSQL pool, concrete backends, and key-service handle.
pub(crate) struct OpenedKeyring {
    pub(crate) keyring: Arc<Keyring>,
    pub(crate) pg_pool: Option<PgPool>,
    pub(crate) pg_keyring: Option<Arc<PostgresKeyring>>,
    pub(crate) files_keyring: Option<Arc<FilesKeyring>>,
    pub(crate) key_service: Option<Arc<dyn KeyService>>,
}

/// Open the configured workspace keyring using the system clock (`bootstrap = true` ensures the
/// root key and core long-lived entries exist, used by `store-init` and verified opens).
pub(crate) fn open_keyring(
    config: &Config,
    root: &Path,
    bootstrap: bool,
) -> Result<OpenedKeyring, StoreError> {
    open_keyring_with_clock(config, root, bootstrap, system_clock())
}

/// Open the configured workspace keyring using a caller-supplied [`PgClock`].
pub(crate) fn open_keyring_with_clock(
    config: &Config,
    root: &Path,
    bootstrap: bool,
    clock: Arc<dyn PgClock>,
) -> Result<OpenedKeyring, StoreError> {
    let kr_cfg = config.backends.keyring.as_ref().ok_or_else(|| {
        StoreError::Invalid("keyring configuration is required for PostgreSQL backends".to_owned())
    })?;
    match kr_cfg {
        KeyringConfig::Files => {
            let dir = root.join("state").join("keys").join("keyring");
            if !bootstrap && !dir.join("state.json").exists() {
                return Err(StoreError::NotProvisioned);
            }
            let files = Arc::new(FilesKeyring::open_with_clock(dir, clock)?);
            if bootstrap {
                let _ = files.get_or_create_long_lived(NAMING_KEY)?;
                let _ = files.get_or_create_long_lived(ATTEST_KEY)?;
                let _ = files.get_or_create_long_lived(STATE_LOOKUP_KEY)?;
            }
            let keyring = Arc::new(Keyring::new(Arc::clone(&files) as Arc<dyn KeyringBackend>));
            Ok(OpenedKeyring {
                keyring,
                pg_pool: None,
                pg_keyring: None,
                files_keyring: Some(files),
                key_service: None,
            })
        }
        KeyringConfig::Postgres {
            connection,
            key_service,
        } => {
            let ks = open_key_service(root, key_service)?;
            let pool_cfg = runtime_connect_config(
                root,
                connection,
                8,
                15_000,
                config.store.lock_timeout_ms,
                "keyring",
            )?;
            let kr_pool = PgPool::connect_runtime(pool_cfg)?;
            let pg_kr =
                Arc::new(PostgresKeyring::new(kr_pool.clone(), Arc::clone(&ks)).with_clock(clock));
            pg_kr.check_schema_version()?;
            if bootstrap {
                pg_kr.bootstrap_root_and_core_keys()?;
            }
            let keyring = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
            Ok(OpenedKeyring {
                keyring,
                pg_pool: Some(kr_pool),
                pg_keyring: Some(pg_kr),
                files_keyring: None,
                key_service: Some(ks),
            })
        }
    }
}

/// Find a declared `[backends.<id>]` configuration by id.
pub(crate) fn find_backend<'a>(
    config: &'a Config,
    id: &str,
) -> Result<&'a BackendConfig, StoreError> {
    config
        .backends
        .backends
        .iter()
        .find(|b| b.id == id)
        .ok_or_else(|| StoreError::Invalid(format!("unknown PostgreSQL backend `{id}`")))
}

/// Connect a runtime pool for `backend`.
pub(crate) fn connect_backend_runtime(
    config: &Config,
    root: &Path,
    backend: &BackendConfig,
) -> Result<PgPool, StoreError> {
    let cfg = runtime_connect_config(
        root,
        &backend.connection,
        backend.pool_size,
        backend.statement_timeout_ms,
        config.store.lock_timeout_ms,
        &format!("backends.{}", backend.id),
    )?;
    PgPool::connect_runtime(cfg)
}

/// Connect an admin connection for `backend`.
pub(crate) fn connect_backend_admin(
    config: &Config,
    root: &Path,
    backend: &BackendConfig,
) -> Result<PgAdminConnection, StoreError> {
    let cfg = admin_connect_config(
        root,
        &backend.connection,
        backend.statement_timeout_ms,
        config.store.lock_timeout_ms,
        &format!("backends.{}", backend.id),
    )?;
    PgAdminConnection::connect(cfg)
}

/// Operator-only metadata snapshot for one PostgreSQL space (`store-show`, section 7.3).
pub(crate) struct PgSpaceShowInfo {
    pub(crate) server: umbel_store::ServerInfo,
    pub(crate) certification: VerifiedCertification,
    pub(crate) epochs: SpaceEpochDiagnostics,
    pub(crate) id_cache_size: usize,
    pub(crate) erasure_horizon: Value,
}

type CachedKeyring = (Arc<Keyring>, Option<PgPool>, Option<KeyServiceDescriptor>);

/// Tag a keyring/key-service [`StoreError::Unavailable`] as `KEYRING_UNAVAILABLE` so command and
/// startup handlers distinguish it from a content database `STORE_UNAVAILABLE` outage.
pub(crate) fn map_keyring_unavailable(err: StoreError) -> StoreError {
    match err {
        err @ StoreError::Unavailable { .. } => {
            StoreError::Invalid(format!("{}: {err}", codes::KEYRING_UNAVAILABLE))
        }
        other => other,
    }
}

/// Runtime-role keyring separation check that preserves which cluster failed when unreachable:
/// content outages stay [`StoreError::Unavailable`] (`STORE_UNAVAILABLE`), while keyring outages
/// are tagged `KEYRING_UNAVAILABLE`.
pub(crate) fn check_separation_preserving_source(
    content_pool: &PgPool,
    keyring_pool: &PgPool,
) -> Result<KeyringSeparationReport, StoreError> {
    let content_info = content_pool.probe_server_info().map_err(|err| match err {
        StoreError::Invalid(msg) => StoreError::Invalid(format!(
            "content cluster cannot read pg_control_system() under runtime role `{}` ({msg}); \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO \"{}\"`",
            content_pool.config().user(),
            content_pool.config().user()
        )),
        other => other,
    })?;
    let keyring_info = keyring_pool.probe_server_info().map_err(|err| match err {
        err @ StoreError::Unavailable { .. } => {
            StoreError::Invalid(format!("{}: {err}", codes::KEYRING_UNAVAILABLE))
        }
        StoreError::Invalid(msg) => StoreError::Invalid(format!(
            "keyring cluster cannot read pg_control_system() under runtime role `{}` ({msg}); \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO \"{}\"`",
            keyring_pool.config().user(),
            keyring_pool.config().user()
        )),
        other => other,
    })?;
    if content_info.system_identifier.trim().is_empty()
        || keyring_info.system_identifier.trim().is_empty()
    {
        return Err(StoreError::Invalid(
            "pg_control_system() returned an empty system_identifier; \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO <runtime_role>`"
                .to_owned(),
        ));
    }
    if content_info.system_identifier == keyring_info.system_identifier {
        return Err(StoreError::Invalid(format!(
            "keyring cluster and content cluster share system_identifier `{}`: \
             the keyring must live on a separate PostgreSQL cluster (section 4.7)",
            content_info.system_identifier
        )));
    }
    Ok(KeyringSeparationReport {
        content_system_id: content_info.system_identifier,
        keyring_system_id: keyring_info.system_identifier,
    })
}

fn is_keyring_unavailable_store_error(err: &StoreError) -> Option<&str> {
    match err {
        StoreError::Invalid(msg) => msg
            .strip_prefix(codes::KEYRING_UNAVAILABLE)
            .map(|rest| rest.trim_start_matches(':').trim()),
        _ => None,
    }
}

/// Per-host PostgreSQL runtime hub owned by [`crate::store::Stores`].
///
/// Field declaration order matters: `contexts` drops before `cache_dirs` so live `PgIndex`
/// handles close before their private `inst-*` cache directories are removed.
pub(crate) struct PgBackendHub {
    workspace: Arc<Workspace>,
    read_only: bool,
    pools: Mutex<BTreeMap<String, PgPool>>,
    keyring: Mutex<Option<OpenedKeyring>>,
    contexts: Mutex<BTreeMap<String, PgSpaceContext>>,
    cache_dirs: Mutex<BTreeMap<String, InstanceCacheRoot>>,
    suspended_allocation_backends: Mutex<BTreeSet<String>>,
}

impl PgBackendHub {
    #[allow(dead_code)] // Used by move guard tests and wired by spaces.moves doctor in Part 5.
    pub(crate) fn new(workspace: Arc<Workspace>) -> Self {
        Self::new_with_read_only(workspace, false)
    }

    pub(crate) fn new_with_read_only(workspace: Arc<Workspace>, read_only: bool) -> Self {
        Self {
            workspace,
            read_only,
            pools: Mutex::new(BTreeMap::new()),
            keyring: Mutex::new(None),
            contexts: Mutex::new(BTreeMap::new()),
            cache_dirs: Mutex::new(BTreeMap::new()),
            suspended_allocation_backends: Mutex::new(BTreeSet::new()),
        }
    }

    /// Host-scoped allocation suspension state shared across all scheduler handles on this `Host`.
    pub(crate) fn is_allocation_suspended(&self, backend_id: &str) -> bool {
        self.suspended_allocation_backends
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains(backend_id)
    }

    /// Suspend fresh epoch allocation for `backend_id` on this `Host` until restart, returning
    /// `true` if newly suspended.
    pub(crate) fn suspend_allocation(&self, backend_id: &str) -> bool {
        self.suspended_allocation_backends
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(backend_id.to_owned())
    }

    fn cache_root_for(&self, backend_id: &str) -> Result<PathBuf, StoreError> {
        let mut guard = self
            .cache_dirs
            .lock()
            .map_err(|_| StoreError::Io("index cache directory map is poisoned".to_owned()))?;
        if let Some(existing) = guard.get(backend_id) {
            return Ok(existing.path().to_path_buf());
        }
        let base = self
            .workspace
            .layout()
            .state_dir()
            .join("cache")
            .join("index");
        let dir = InstanceCacheRoot::open(&base, backend_id)?;
        let path = dir.path().to_path_buf();
        guard.insert(backend_id.to_owned(), dir);
        Ok(path)
    }

    pub(crate) fn pool_for(&self, backend_id: &str) -> Result<PgPool, StoreError> {
        let mut guard = self
            .pools
            .lock()
            .map_err(|_| StoreError::Io("postgres pool table is poisoned".to_owned()))?;
        if let Some(pool) = guard.get(backend_id) {
            return Ok(pool.clone());
        }
        let backend = find_backend(self.workspace.config(), backend_id)?;
        let pool =
            connect_backend_runtime(self.workspace.config(), self.workspace.root(), backend)?;
        guard.insert(backend_id.to_owned(), pool.clone());
        Ok(pool)
    }

    pub(crate) fn keyring(&self) -> Result<CachedKeyring, StoreError> {
        let mut guard = self
            .keyring
            .lock()
            .map_err(|_| StoreError::Io("keyring cache is poisoned".to_owned()))?;
        if let Some(opened) = guard.as_ref() {
            return Ok((
                Arc::clone(&opened.keyring),
                opened.pg_pool.clone(),
                opened.key_service.as_ref().map(|ks| ks.descriptor()),
            ));
        }
        let opened = open_keyring(self.workspace.config(), self.workspace.root(), false)?;
        let out = (
            Arc::clone(&opened.keyring),
            opened.pg_pool.clone(),
            opened.key_service.as_ref().map(|ks| ks.descriptor()),
        );
        *guard = Some(opened);
        Ok(out)
    }

    /// Force-refresh the cached keyring (if already opened) after an out-of-band keyring mutation
    /// such as `store-rekey` or `store-root-rotate`.
    pub(crate) fn refresh_keyring_if_open(&self) {
        if let Ok(guard) = self.keyring.lock()
            && let Some(opened) = guard.as_ref()
        {
            let _ = opened.keyring.force_refresh();
        }
    }

    /// Verify keyring separation, schema version, server support, and certification for
    /// `backend_id` at `required_scope` (`Space` for spaces, `Full` for `deployment.state`).
    pub(crate) fn verify_backend(
        &self,
        backend_id: &str,
        required_scope: CertificationScope,
    ) -> Result<
        (
            PgPool,
            Arc<Keyring>,
            umbel_store::ServerInfo,
            VerifiedCertification,
        ),
        CertError,
    > {
        let pool = self.pool_for(backend_id).map_err(CertError::Other)?;
        let server = pool.probe_server_info().map_err(CertError::Other)?;
        check_server_support(&server, today_utc()).map_err(CertError::Other)?;
        let (keyring, kr_pool, _) = self.keyring().map_err(|err| match err {
            StoreError::Unavailable { .. } => CertError::KeyringUnavailable {
                reason: err.to_string(),
            },
            other => CertError::Other(other),
        })?;
        if let Some(kr_pool) = &kr_pool {
            check_separation_preserving_source(&pool, kr_pool).map_err(|err| {
                if let Some(reason) = is_keyring_unavailable_store_error(&err) {
                    CertError::KeyringUnavailable {
                        reason: reason.to_owned(),
                    }
                } else {
                    CertError::Other(err)
                }
            })?;
        }
        let _ = check_schema_version(&pool).map_err(CertError::Other)?;
        let verified = verify_backend_certification(&pool, &keyring, &server, required_scope)
            .map_err(|err| match err {
                CertFailure::Uncertified { reason } => CertError::Uncertified {
                    backend: backend_id.to_owned(),
                    reason,
                },
                CertFailure::Tampered { reason } => CertError::Tampered {
                    backend: backend_id.to_owned(),
                    reason,
                },
                CertFailure::KeyringUnavailable { reason } => {
                    CertError::KeyringUnavailable { reason }
                }
                CertFailure::Store(err) => CertError::Other(err),
            })?;
        Ok((pool, keyring, server, verified))
    }

    /// Check that the backend serving `space_id` is certified at `CertificationScope::Space` (and
    /// passes MAC + separation + schema checks).
    pub(crate) fn check_space_certified(&self, space_id: &SpaceId) -> Result<(), CertError> {
        let backend_id = self.workspace.config().backends.backend_of(space_id);
        if backend_id == crate::workspace::EMBEDDED_BACKEND {
            return Ok(());
        }
        let _ = self.verify_backend(backend_id, CertificationScope::Space)?;
        Ok(())
    }

    /// Check that `deployment.state` is certified at `CertificationScope::Full` (D235).
    pub(crate) fn check_state_certified(&self, backend_id: &str) -> Result<(), CertError> {
        let _ = self.verify_backend(backend_id, CertificationScope::Full)?;
        Ok(())
    }

    /// Check runtime-role keyring separation for every declared PostgreSQL content backend
    /// (including unassigned backends) so bare `Host::mcp_server()` embedders enforce the same
    /// separation preflight as `umbel serve`, `Host::http_router()`, and `Host::http_server()`.
    pub(crate) fn check_declared_backends_separated(&self) -> Result<(), CertError> {
        let config = self.workspace.config();
        if config.backends.backends.is_empty()
            || !matches!(
                config.backends.keyring,
                Some(KeyringConfig::Postgres { .. })
            )
        {
            return Ok(());
        }
        let (_, kr_pool, _) = self.keyring().map_err(|err| match err {
            StoreError::Unavailable { .. } => CertError::KeyringUnavailable {
                reason: err.to_string(),
            },
            other => CertError::Other(other),
        })?;
        let Some(kr_pool) = kr_pool else {
            return Ok(());
        };
        for backend in &config.backends.backends {
            let pool = self.pool_for(&backend.id).map_err(CertError::Other)?;
            check_separation_preserving_source(&pool, &kr_pool).map_err(|err| {
                if let Some(reason) = is_keyring_unavailable_store_error(&err) {
                    CertError::KeyringUnavailable {
                        reason: reason.to_owned(),
                    }
                } else {
                    CertError::Other(err)
                }
            })?;
        }
        Ok(())
    }

    /// Check whether a PostgreSQL space's schema is already initialized (purely read-only,
    /// used by `store_doctor` so diagnostic checks inspect live PostgreSQL spaces without skipping
    /// them for lacking local `store.sqlite3` files).
    pub(crate) fn space_schema_exists(&self, space_id: &SpaceId) -> Result<bool, StoreError> {
        let backend_id = self.workspace.config().backends.backend_of(space_id);
        let (pool, keyring, _server, _cert) = self
            .verify_backend(backend_id, CertificationScope::Space)
            .map_err(cert_error_to_store_error)?;
        let naming_key = keyring.load_long_lived_key(NAMING_KEY)?;
        let schema = SchemaName::for_space(&naming_key, space_id.as_str());
        umbel_store_postgres::space_schema_exists(&pool, &schema)
    }

    /// Open a PostgreSQL-backed space after enforcing separation, schema version, server support,
    /// and `Space`-scope certification (including `mac` verification).
    #[allow(dead_code)]
    pub(crate) fn open_space(&self, space_id: &SpaceId) -> Result<Arc<SpaceStores>, StoreError> {
        self.open_space_with_mode(space_id, self.read_only, true)
    }

    /// Open a PostgreSQL-backed space strictly read-only (never rolling forward, never verifying
    /// epochs with pending destruction resumption, never creating a lexical index, and never
    /// populating the writable context cache), regardless of whether the enclosing host was sealed
    /// in read-only mode (used by `workspace-doctor`, including mixed CLI batches).
    pub(crate) fn open_space_readonly(
        &self,
        space_id: &SpaceId,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        self.open_space_with_mode(space_id, true, false)
    }

    fn open_space_with_mode(
        &self,
        space_id: &SpaceId,
        read_only: bool,
        cache_context: bool,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        let backend_id = self.workspace.config().backends.backend_of(space_id);
        self.open_space_on_backend_inner(
            space_id,
            backend_id,
            read_only,
            cache_context,
            None,
            None,
            None,
        )
        .map(|(stores, _)| stores)
    }

    /// Like [`Self::open_space`], additionally verifying that the live `<schema>.head.store_id`
    /// matches `expected_store_id` (when supplied by reconciliation) and refusing an unapproved
    /// move-bound target (`mv:...`) when `expected_store_id` is `None` (`#197`). Returns the
    /// opened handle together with the exact bound `store_id`.
    pub(crate) fn open_space_checked(
        &self,
        space_id: &SpaceId,
        expected_store_id: Option<&str>,
    ) -> Result<(Arc<SpaceStores>, String), StoreError> {
        let backend_id = self.workspace.config().backends.backend_of(space_id);
        self.open_space_on_backend_inner(
            space_id,
            backend_id,
            self.read_only,
            !self.read_only,
            None,
            None,
            expected_store_id,
        )
    }

    /// Build a [`PgSpaceContext`] (and return the loaded `naming` key) for `(space_id, backend_id)`
    /// without running `open_and_roll_forward` or opening `PgIndex` — used by `moves` to inspect
    /// marks, prepare a target schema, or retire a source schema on an explicit backend id.
    pub(crate) fn context_for_backend(
        &self,
        space_id: &SpaceId,
        backend_id: &str,
    ) -> Result<(PgSpaceContext, zeroize::Zeroizing<[u8; 32]>), StoreError> {
        let backend = find_backend(self.workspace.config(), backend_id)?;
        let pool = self.pool_for(backend_id)?;
        let (keyring, _, _) = self.keyring().map_err(map_keyring_unavailable)?;
        let naming_key = keyring
            .load_long_lived_key(NAMING_KEY)
            .map_err(map_keyring_unavailable)?;
        let schema = SchemaName::for_space(&naming_key, space_id.as_str());
        let cache_root = self.cache_root_for(backend_id)?;
        let ctx = PgSpaceContext::new(
            pool,
            keyring,
            backend_id.to_owned(),
            space_id.as_str().to_owned(),
            schema,
            backend.rotate_hours,
        )
        .with_index_cache_root(&cache_root);
        Ok((ctx, naming_key))
    }

    /// Open a PostgreSQL space on an explicit `backend_id` after verifying backend certification
    /// (`Space` scope), keyring separation, and schema version. When `cache_context` is `true`,
    /// records the context in `self.contexts` (for `store-show`).
    pub(crate) fn open_space_on_backend(
        &self,
        space_id: &SpaceId,
        backend_id: &str,
        cache_context: bool,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        self.open_space_on_backend_inner(
            space_id,
            backend_id,
            false,
            cache_context,
            None,
            None,
            None,
        )
        .map(|(stores, _)| stores)
    }

    /// Like [`Self::open_space_on_backend`], verifying `head.store_id == expected_store_id` when
    /// supplied so callers such as `store-move` source freeze cannot silently bind a replacement
    /// incarnation (`#198`).
    pub(crate) fn open_space_on_backend_checked(
        &self,
        space_id: &SpaceId,
        backend_id: &str,
        cache_context: bool,
        expected_store_id: Option<&str>,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        self.open_space_on_backend_inner(
            space_id,
            backend_id,
            false,
            cache_context,
            None,
            None,
            expected_store_id,
        )
        .map(|(stores, _)| stores)
    }

    /// Open a PostgreSQL move target bound to `(move_id, expected_store_id)` so index uploads and
    /// generation commits atomically verify `head.store_id == expected_store_id` and
    /// `umbel_meta.moves.state == 'copying'` before committing.
    #[allow(dead_code)] // Wired by `store-move` in Part 5.
    pub(crate) fn open_space_on_backend_for_move(
        &self,
        space_id: &SpaceId,
        backend_id: &str,
        move_id: &str,
        expected_store_id: &str,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        self.open_space_on_backend_inner(
            space_id,
            backend_id,
            false,
            false,
            Some((move_id.to_owned(), expected_store_id.to_owned())),
            None,
            None,
        )
        .map(|(stores, _)| stores)
    }

    /// Open an explicit move-bound read-only verifier handle for `(move_id, expected_store_id)`,
    /// permitting authenticated reads while `umbel_meta.moves.state` is `'copying'` or `'verified'`
    /// (`#264`).
    pub(crate) fn open_space_on_backend_for_move_verify(
        &self,
        space_id: &SpaceId,
        backend_id: &str,
        move_id: &str,
        expected_store_id: &str,
    ) -> Result<Arc<SpaceStores>, StoreError> {
        self.open_space_on_backend_inner(
            space_id,
            backend_id,
            false,
            false,
            None,
            Some((move_id.to_owned(), expected_store_id.to_owned())),
            None,
        )
        .map(|(stores, _)| stores)
    }

    #[allow(clippy::too_many_arguments)]
    fn open_space_on_backend_inner(
        &self,
        space_id: &SpaceId,
        backend_id: &str,
        read_only: bool,
        cache_context: bool,
        move_writer_guard: Option<(String, String)>,
        move_reader_guard: Option<(String, String)>,
        expected_store_id: Option<&str>,
    ) -> Result<(Arc<SpaceStores>, String), StoreError> {
        let backend = find_backend(self.workspace.config(), backend_id)?;
        let (pool, keyring, _server, _cert) = self
            .verify_backend(backend_id, CertificationScope::Space)
            .map_err(cert_error_to_store_error)?;
        let naming_key = keyring
            .load_long_lived_key(NAMING_KEY)
            .map_err(map_keyring_unavailable)?;
        let schema = SchemaName::for_space(&naming_key, space_id.as_str());
        let is_move_guarded = move_writer_guard.is_some() || move_reader_guard.is_some();
        let (ctx, index, admin, bound_store_id): (
            PgSpaceContext,
            Arc<dyn umbel_store::SearchIndex>,
            Arc<PgSpaceAdmin>,
            String,
        ) = if read_only {
            let ctx = PgSpaceContext::new(
                pool,
                keyring,
                backend_id.to_owned(),
                space_id.as_str().to_owned(),
                schema,
                backend.rotate_hours,
            );
            PgSpaceAdmin::new(ctx.clone()).verify_open_readonly()?;
            let head = ctx.read_head_hint()?;
            if let Some(expected) = expected_store_id {
                if head.store_id != expected {
                    return Err(StoreError::Busy);
                }
                ctx.bind_store_id(expected);
            } else {
                ctx.bind_store_id(&head.store_id);
            }
            let index: Arc<dyn umbel_store::SearchIndex> =
                Arc::new(PgReadOnlyIndex::new(ctx.clone()));
            let admin = Arc::new(PgSpaceAdmin::new(ctx.clone()));
            (ctx, index, admin, head.store_id)
        } else {
            let cache_root = self.cache_root_for(backend_id)?;
            let mut ctx = PgSpaceContext::new(
                pool,
                keyring,
                backend_id.to_owned(),
                space_id.as_str().to_owned(),
                schema,
                backend.rotate_hours,
            )
            .with_index_cache_root(&cache_root);
            if let Some((mid, sid)) = move_writer_guard {
                ctx = ctx.with_move_writer_guard(mid, sid);
            } else if let Some((mid, sid)) = move_reader_guard {
                ctx = ctx.with_move_reader_guard(mid, sid);
            }
            // Roll forward any unfinished retire mark and verify current epoch key before serving.
            PgSpaceAdmin::new(ctx.clone()).open_and_roll_forward()?;
            ctx.key_admin().verify_current_epoch()?;
            let bound_store_id = if !is_move_guarded {
                let head = ctx.read_head_hint()?;
                if let Some(expected) = expected_store_id {
                    if head.store_id != expected {
                        return Err(StoreError::Busy);
                    }
                    ctx.bind_store_id(expected);
                } else {
                    ctx.bind_store_id(&head.store_id);
                }
                head.store_id
            } else {
                ctx.read_head_hint()?.store_id
            };
            let pg_index = Arc::new(PgIndex::open(
                ctx.clone(),
                &cache_root,
                Duration::from_millis(self.workspace.config().store.lock_timeout_ms),
            )?);
            let admin = Arc::new(PgSpaceAdmin::new(ctx.clone()).with_index(Arc::clone(&pg_index)));
            (
                ctx,
                pg_index as Arc<dyn umbel_store::SearchIndex>,
                admin,
                bound_store_id,
            )
        };
        let documents = Arc::new(PgDocumentStore::new(ctx.clone()));
        let graph = Arc::new(PgGraphStore::new(ctx.clone()));
        let memory = Arc::new(PgMemoryStore::new(ctx.clone()));
        if cache_context && let Ok(mut guard) = self.contexts.lock() {
            guard.insert(space_id.as_str().to_owned(), ctx);
        }
        Ok((
            Arc::new(SpaceStores {
                documents,
                graph,
                index,
                memory,
                admin: admin.clone(),
                #[cfg(feature = "store-embedded")]
                sqlite: None,
                #[cfg(feature = "store-embedded")]
                tantivy: None,
                #[cfg(feature = "store-embedded")]
                sqlite_memory: None,
                #[cfg(feature = "store-embedded")]
                embedded_admin: None,
                pg_admin: Some(admin),
            }),
            bound_store_id,
        ))
    }

    /// Evict any cached context for `space_id` after a move or abort changes its state.
    pub(crate) fn evict_context(&self, space_id: &str) {
        if let Ok(mut guard) = self.contexts.lock() {
            guard.remove(space_id);
        }
    }

    /// Operator-only backend details for `store-show` on a PostgreSQL space.
    pub(crate) fn space_show_info(
        &self,
        space_id: &SpaceId,
    ) -> Result<PgSpaceShowInfo, StoreError> {
        let backend_id = self.workspace.config().backends.backend_of(space_id);
        let backend = find_backend(self.workspace.config(), backend_id)?;
        let (pool, keyring, server, certification) = self
            .verify_backend(backend_id, CertificationScope::Space)
            .map_err(cert_error_to_store_error)?;
        let naming_key = keyring.load_long_lived_key(NAMING_KEY)?;
        let schema = SchemaName::for_space(&naming_key, space_id.as_str());
        let epochs = inspect_space_epochs(&pool, &keyring, backend_id, &schema)?;
        let id_cache_size = self
            .contexts
            .lock()
            .ok()
            .and_then(|map| map.get(space_id.as_str()).map(|ctx| ctx.id_cache().len()))
            .unwrap_or(0);
        let erasure_horizon =
            erasure_horizon_value(backend, self.workspace.config().backends.keyring.as_ref());
        Ok(PgSpaceShowInfo {
            server,
            certification,
            epochs,
            id_cache_size,
            erasure_horizon,
        })
    }
}

/// Convert a [`CertError`] into a [`StoreError`] with generic, redacted wording (no backend ids or
/// cluster `system_identifier`s) so plugin/non-operator error paths can never leak operator-only
/// backend details; operator paths map [`CertError`] directly through
/// `cert_error_to_command_error`.
fn cert_error_to_store_error(err: CertError) -> StoreError {
    match err {
        CertError::Uncertified { .. } => StoreError::Invalid(format!(
            "{}: the space's store backend is not certified",
            codes::STORE_BACKEND_UNCERTIFIED
        )),
        CertError::Tampered { .. } => StoreError::Corrupt(
            "the space's store backend failed integrity verification".to_owned(),
        ),
        CertError::KeyringUnavailable { .. } => StoreError::Invalid(format!(
            "{}: the store keyring is temporarily unavailable",
            codes::KEYRING_UNAVAILABLE
        )),
        CertError::Other(err) => err,
    }
}

/// Startup verification for `umbel serve` and embedder servers (sections 4.2, 4.7, 4.10, 4.11,
/// 5.5, 5.6 and D235).
///
/// Always checks runtime-role keyring separation for **every** declared PostgreSQL content backend
/// (including backends not yet assigned to a space), enforces required certification scope
/// (`Space` for space backends, `Full` for `deployment.state`) and session-level pooling on every
/// assigned backend, and in `deployment.instances = "shared"` mode enforces `deployment.local_state`
/// (no local state files) and registers this instance in `<state>.deployment_instances` after
/// verifying `deployment.config` compatibility with all live peers.
pub(crate) fn check_at_start(
    workspace: &Workspace,
    stores: &crate::store::Hub,
    shared_state: Option<&Arc<super::state::SharedStateHub>>,
) -> Result<(), HostError> {
    let config = workspace.config();
    if config.backends.backends.is_empty() {
        return Ok(());
    }
    let pg = stores.pg_hub();

    // 0. Shared-deployment local state emptiness guard (section 5.5, 5.6: `deployment.local_state`).
    if workspace.is_shared_deployment() {
        let leftovers = super::state::check_local_state_empty(workspace.root());
        if !leftovers.is_empty() {
            return Err(HostError::new(
                crate::workspace::codes::WORKSPACE_UNHEALTHY,
                format!(
                    "deployment.local_state failed: local state files present in shared deployment ({})",
                    leftovers.join(", ")
                ),
                "Migrate local state with `umbel store move --state --to <backend>` while `deployment.instances = \"single\"`, or remove stale local state files before starting in shared mode.".to_owned(),
            ));
        }
    }

    // 1. Check keyring separation under the runtime role for EVERY declared content backend when a
    //    PostgreSQL keyring is configured, even if a backend currently serves no spaces.
    if matches!(
        config.backends.keyring,
        Some(KeyringConfig::Postgres { .. })
    ) {
        let (_, kr_pool, _) = pg.keyring().map_err(|err| match err {
            StoreError::Unavailable { .. } => HostError::new(
                codes::KEYRING_UNAVAILABLE,
                format!("Keyring or key service is unavailable at start: {err}"),
                "Check [keyring] connectivity and [keyring.key_service] availability, then retry."
                    .to_owned(),
            )
            .with_retryable(true),
            other => {
                let cmd = crate::store::command_error(&other);
                HostError::new(
                    &cmd.code,
                    format!("Keyring failed startup check: {}", cmd.message),
                    cmd.suggestion.unwrap_or_else(|| {
                        "Run `umbel call workspace-doctor` to inspect keyring health.".to_owned()
                    }),
                )
                .with_retryable(cmd.retryable.unwrap_or(false))
            }
        })?;
        if let Some(kr_pool) = &kr_pool {
            for backend in &config.backends.backends {
                let pool = pg.pool_for(&backend.id).map_err(|err| {
                    let cmd = crate::store::command_error(&err);
                    HostError::new(
                        &cmd.code,
                        format!(
                            "Backend `{}` failed startup connection: {}",
                            backend.id, cmd.message
                        ),
                        cmd.suggestion.unwrap_or_else(|| {
                            "Run `umbel call workspace-doctor` to inspect backend health."
                                .to_owned()
                        }),
                    )
                    .with_retryable(cmd.retryable.unwrap_or(false))
                })?;
                check_separation_preserving_source(&pool, kr_pool).map_err(|err| {
                    if let Some(reason) = is_keyring_unavailable_store_error(&err) {
                        HostError::new(
                            codes::KEYRING_UNAVAILABLE,
                            format!(
                                "Keyring separation check for backend `{}` could not reach keyring: {reason}",
                                backend.id
                            ),
                            "Check [keyring] connectivity and retry.".to_owned(),
                        )
                        .with_retryable(true)
                    } else if let StoreError::Unavailable { .. } = &err {
                        HostError::new(
                            codes::STORE_UNAVAILABLE,
                            format!(
                                "Backend `{}` is unavailable during startup separation check: {err}",
                                backend.id
                            ),
                            "Check backend connectivity and retry.".to_owned(),
                        )
                        .with_retryable(true)
                    } else {
                        let cmd = crate::store::command_error(&err);
                        HostError::new(
                            &cmd.code,
                            format!(
                                "Backend `{}` failed runtime-role keyring separation check: {}",
                                backend.id, cmd.message
                            ),
                            "Host the keyring on a separate PostgreSQL cluster and grant EXECUTE on pg_catalog.pg_control_system() to the runtime role.".to_owned(),
                        )
                        .with_retryable(cmd.retryable.unwrap_or(false))
                    }
                })?;
            }
        }
    }

    // 2. Enforce required certification scope and session-level pooling on every assigned backend.
    let mut required_scopes: BTreeMap<&str, CertificationScope> = BTreeMap::new();
    for (_, backend_id) in &config.backends.space_backends {
        required_scopes
            .entry(backend_id.as_str())
            .or_insert(CertificationScope::Space);
    }
    if let Some(state_backend) = config.backends.state.as_deref() {
        required_scopes.insert(state_backend, CertificationScope::Full);
    }
    for (backend_id, required_scope) in required_scopes {
        let (pool, _keyring, _server, _cert) = pg
            .verify_backend(backend_id, required_scope)
            .map_err(|err| match err {
                CertError::Uncertified { backend, reason } => HostError::new(
                    codes::STORE_BACKEND_UNCERTIFIED,
                    format!("Backend `{backend}` is not certified: {reason}"),
                    format!("Run `umbel call store-certify backend={backend}` before starting serve."),
                ),
                CertError::Tampered { backend, reason } => HostError::new(
                    codes::STORE_CORRUPT,
                    format!("Backend `{backend}` certification MAC verification failed: {reason}"),
                    format!("Investigate tampering on `{backend}` and re-run `umbel call store-certify backend={backend}`."),
                ),
                CertError::KeyringUnavailable { reason } => HostError::new(
                    codes::KEYRING_UNAVAILABLE,
                    format!("Keyring or key service is unavailable at start: {reason}"),
                    "Check [keyring] connectivity and [keyring.key_service] availability, then retry.".to_owned(),
                )
                .with_retryable(true),
                CertError::Other(err) => {
                    let cmd = crate::store::command_error(&err);
                    HostError::new(
                        &cmd.code,
                        format!("Backend `{backend_id}` failed startup check: {}", cmd.message),
                        cmd.suggestion.unwrap_or_else(|| {
                            "Run `umbel call workspace-doctor` to inspect backend health.".to_owned()
                        }),
                    )
                    .with_retryable(cmd.retryable.unwrap_or(false))
                }
            })?;
        // Verify direct session-level connection (reject transaction/statement pooling proxies).
        pool.check_pooling().map_err(|err| {
            let retryable = matches!(err, StoreError::Unavailable { .. });
            HostError::new(
                codes::STORE_UNAVAILABLE,
                format!("Backend `{backend_id}` failed pooling check at start: {err}"),
                "Connect directly to PostgreSQL or through session-mode pooling (section 4.2)."
                    .to_owned(),
            )
            .with_retryable(retryable)
        })?;
    }

    // 3. In `shared` mode, verify `@state` epoch health and atomically verify peer config digest /
    //    binary version compatibility while registering this instance (`deployment.config`).
    if workspace.is_shared_deployment() {
        let Some(shared) = shared_state else {
            return Err(HostError::new(
                codes::STORE_UNAVAILABLE,
                "Shared deployment state hub is not initialized".to_owned(),
                "Run `umbel call store-init` and `umbel call store-certify` on the state backend, then restart.".to_owned(),
            ));
        };
        shared
            .context()
            .key_admin()
            .verify_current_epoch_readonly()
            .map_err(|err| {
                let cmd = crate::store::command_error(&err);
                HostError::new(
                    &cmd.code,
                    format!(
                        "Shared state backend epoch check failed at start: {}",
                        cmd.message
                    ),
                    cmd.suggestion.unwrap_or_else(|| {
                        "Run `umbel call workspace-doctor` to inspect @state epoch health."
                            .to_owned()
                    }),
                )
                .with_retryable(cmd.retryable.unwrap_or(false))
            })?;
        // Preflight checks peer compatibility without registering a live instance row;
        // `SharedStateHub::acquire_serving_lease` owns registration once serving starts so
        // constructing and dropping an unserved `HttpServer` never leaves a live peer behind.
        shared.check_peers_compatible().map_err(|err| {
            let retryable = matches!(err, StoreError::Unavailable { .. });
            let code = if retryable {
                codes::STORE_UNAVAILABLE
            } else {
                crate::workspace::codes::WORKSPACE_UNHEALTHY
            };
            HostError::new(
                code,
                format!("Shared deployment startup check failed: {err}"),
                "Ensure every instance in this shared deployment runs the same umbel.toml configuration and a binary version within one minor release (section 5.6).".to_owned(),
            )
            .with_retryable(retryable)
        })?;
    }
    Ok(())
}

/// Best-effort backend status summary for operator `workspace-show`.
pub(crate) fn workspace_show_backends(
    workspace: &Workspace,
    stores: &crate::store::Hub,
) -> Vec<Value> {
    let config = workspace.config();
    let pg = stores.pg_hub();
    config
        .backends
        .backends
        .iter()
        .map(|backend| {
            let required = if config.backends.state.as_deref() == Some(backend.id.as_str()) {
                CertificationScope::Full
            } else {
                CertificationScope::Space
            };
            let cert_json = match pg.verify_backend(&backend.id, required) {
                Ok((_, _, server, verified)) => json!({
                    "certified": true,
                    "scope": verified.scope.as_str(),
                    "at": verified.at,
                    "suiteVersion": verified.suite_version,
                    "groups": verified.groups,
                    "cases": verified.cases,
                    "server": server,
                }),
                Err(CertError::Uncertified { reason, .. }) => json!({
                    "certified": false,
                    "reason": reason,
                }),
                Err(CertError::Tampered { reason, .. }) => json!({
                    "certified": false,
                    "tampered": true,
                    "reason": reason,
                }),
                Err(CertError::KeyringUnavailable { reason }) => json!({
                    "certified": false,
                    "keyringUnavailable": true,
                    "reason": reason,
                }),
                Err(CertError::Other(err)) => json!({
                    "certified": false,
                    "reason": err.to_string(),
                }),
            };
            json!({
                "id": backend.id,
                "kind": "postgres",
                "rotateHours": backend.rotate_hours,
                "recoveryDays": backend.recovery_days,
                "erasureHorizon": erasure_horizon_value(backend, config.backends.keyring.as_ref()),
                "certification": cert_json,
            })
        })
        .collect()
}

/// Idempotently initialize the workspace's keyring and configured PostgreSQL backends
/// (`store-init`, section 7.1). Uses admin credentials to create/upgrade schemas and forced RLS,
/// and runtime credentials to register spaces, verify cluster separation, and provision epoch 1.
pub(crate) fn init_workspace_backends(
    workspace: &Workspace,
    backend_filter: Option<&str>,
) -> Result<Value, StoreError> {
    let config = workspace.config();
    let root = workspace.root();
    if config.backends.backends.is_empty() {
        return Err(StoreError::Invalid(
            "no [backends.<id>] PostgreSQL instances are declared in umbel.toml".to_owned(),
        ));
    }
    let selected: Vec<&BackendConfig> = match backend_filter {
        Some(id) => vec![find_backend(config, id)?],
        None => config.backends.backends.iter().collect(),
    };

    // Pre-check: for a PostgreSQL keyring, verify cluster separation against every selected
    // content backend BEFORE creating `umbel_keyring`, so a same-cluster misconfiguration never
    // pollutes a content database with keyring tables.
    if let Some(KeyringConfig::Postgres { connection, .. }) = config.backends.keyring.as_ref() {
        let kr_runtime_cfg = runtime_connect_config(
            root,
            connection,
            4,
            15_000,
            config.store.lock_timeout_ms,
            "keyring",
        )?;
        let kr_runtime_pool =
            PgPool::connect_runtime(kr_runtime_cfg).map_err(map_keyring_unavailable)?;
        for backend in &selected {
            let content_pool = connect_backend_runtime(config, root, backend)?;
            let server = content_pool.probe_server_info()?;
            check_server_support(&server, today_utc())?;
            check_separation_preserving_source(&content_pool, &kr_runtime_pool)?;
        }
    }

    // Step 1: initialize keyring schema (if PostgreSQL keyring) and bootstrap core long-lived keys.
    let keyring_summary = match config.backends.keyring.as_ref() {
        Some(KeyringConfig::Postgres { connection, .. }) => {
            let kr_admin_cfg = admin_connect_config(
                root,
                connection,
                15_000,
                config.store.lock_timeout_ms,
                "keyring",
            )?;
            let kr_admin =
                PgAdminConnection::connect(kr_admin_cfg).map_err(map_keyring_unavailable)?;
            let kr_report =
                migrate_keyring(&kr_admin, &connection.user).map_err(map_keyring_unavailable)?;
            json!({
                "kind": "postgres",
                "schemaVersion": kr_report.version,
                "status": migration_status_str(kr_report.status),
            })
        }
        Some(KeyringConfig::Files) => json!({
            "kind": "files",
            "status": "ready",
        }),
        None => {
            return Err(StoreError::Invalid(
                "[keyring] is required in umbel.toml before running store-init".to_owned(),
            ));
        }
    };

    let opened_kr = open_keyring(config, root, true).map_err(map_keyring_unavailable)?;
    let naming_key = opened_kr
        .keyring
        .long_lived_key(NAMING_KEY)
        .map_err(map_keyring_unavailable)?;

    // Step 2: migrate `umbel_meta` and every configured space schema on each selected backend.
    let mut backend_reports = Vec::with_capacity(selected.len());
    for backend in selected {
        let admin = connect_backend_admin(config, root, backend)?;
        let runtime_pool = connect_backend_runtime(config, root, backend)?;
        let server = runtime_pool.probe_server_info()?;
        check_server_support(&server, today_utc())?;
        if let Some(kr_pool) = &opened_kr.pg_pool {
            check_separation_preserving_source(&runtime_pool, kr_pool)?;
        }

        let meta_report = migrate_meta(&admin, &backend.connection.user)?;
        let mut space_reports = Vec::new();
        for space in workspace.spaces() {
            if config.backends.backend_of(&space.id) != backend.id {
                continue;
            }
            let schema = SchemaName::for_space(&naming_key, space.id.as_str());
            let mut rand = [0u8; 8];
            fill_random(&mut rand)?;
            let store_id = format!("st-{}", encode_hex(&rand));
            let sp_report = migrate_space(&admin, &schema, &backend.connection.user, &store_id)?;
            register_space(
                &runtime_pool,
                naming_key.clone(),
                space.id.as_str(),
                &schema,
            )?;
            let key_admin = PgKeyAdmin::new(
                runtime_pool.clone(),
                Arc::clone(&opened_kr.keyring),
                backend.id.clone(),
                space.id.as_str().to_owned(),
                schema.clone(),
                backend.rotate_hours,
            );
            let epoch = key_admin.initialize_epoch()?;
            space_reports.push(json!({
                "space": space.id.as_str(),
                "schema": schema.as_str(),
                "status": migration_status_str(sp_report.status),
                "currentEpoch": epoch,
            }));
        }
        let state_report = if config.backends.state.as_deref() == Some(backend.id.as_str()) {
            let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
            let mut rand = [0u8; 8];
            fill_random(&mut rand)?;
            let store_id = format!("st-{}", encode_hex(&rand));
            let st_report =
                migrate_state(&admin, &state_schema, &backend.connection.user, &store_id)?;
            register_space(
                &runtime_pool,
                naming_key.clone(),
                STATE_SPACE_NAME,
                &state_schema,
            )?;
            let state_ctx = PgStateContext::new(
                runtime_pool.clone(),
                Arc::clone(&opened_kr.keyring),
                backend.id.clone(),
                state_schema.clone(),
                backend.rotate_hours,
            );
            let state_epoch = PgStateKeyAdmin::new(state_ctx).initialize_epoch()?;
            Some(json!({
                "schema": state_schema.as_str(),
                "status": migration_status_str(st_report.status),
                "currentEpoch": state_epoch,
            }))
        } else {
            None
        };
        let mut entry = json!({
            "id": backend.id,
            "kind": "postgres",
            "schemaVersion": SCHEMA_VERSION,
            "metaStatus": migration_status_str(meta_report.status),
            "server": server,
            "spaces": space_reports,
        });
        if let Some(state_obj) = state_report {
            entry["state"] = state_obj;
        }
        backend_reports.push(entry);
    }

    Ok(json!({
        "keyring": keyring_summary,
        "backends": backend_reports,
    }))
}

fn migration_status_str(status: MigrationStatus) -> &'static str {
    match status {
        MigrationStatus::Created => "created",
        MigrationStatus::Upgraded { .. } => "upgraded",
        MigrationStatus::UpToDate => "up_to_date",
    }
}
