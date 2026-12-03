//! Shared-deployment host state hub, local-state emptiness check, and canonical deployment
//! configuration digest (phase 6 specification, sections 5.1–5.7; D145, D146, D149, D235).

use std::fs;
use std::path::Path;
use std::sync::Arc;

#[cfg(feature = "store-postgres")]
use umbel_store::StoreError;
#[cfg(feature = "store-postgres")]
use umbel_store::conformance::CertificationScope;
#[cfg(feature = "store-postgres")]
use umbel_store::state::{KeyStore, Projection};
#[cfg(feature = "store-postgres")]
use umbel_store_postgres::{
    DEFAULT_INSTANCE_LIVE_TTL_MS, DeploymentInstance, NAMING_KEY, PgDeploymentRegistry,
    PgStateContext, PgStateKeyAdmin, PgStateStores, STATE_SPACE_NAME, SchemaName, encode_hex,
    fill_random, space_schema_exists,
};
#[cfg(feature = "store-postgres")]
use zeroize::Zeroizing;

#[cfg(all(feature = "store-postgres", feature = "auth"))]
use super::config_digest::load_http_tls_client_ca_der;
#[cfg(feature = "store-postgres")]
use super::config_digest::{
    VerifiedBackendIdentity, bind_host_keys_digest, collect_verified_backend_identities,
    deployment_config_digest, host_keys_digest, host_keys_digest_map,
};
#[cfg(feature = "store-postgres")]
use super::postgres::{PgBackendHub, find_backend};
#[cfg(feature = "store-postgres")]
use crate::plugins::CompiledCatalog;

/// Warning threshold for `deployment.clock` skew between the local host and PostgreSQL
/// `clock_timestamp()` (phase 6 specification, sections 5.4 and 7.2).
#[cfg(feature = "store-postgres")]
pub(crate) const CLOCK_SKEW_WARN_MS: i64 = 5_000;

/// Periodic heartbeat interval for a running `shared` instance (30 seconds; TTL is 120 seconds).
#[cfg(feature = "store-postgres")]
pub(crate) const INSTANCE_HEARTBEAT_INTERVAL: std::time::Duration =
    std::time::Duration::from_secs(30);

/// Monotonic safety deadline before `DEFAULT_INSTANCE_LIVE_TTL_MS` (120 s): if no heartbeat has
/// been confirmed within 90 seconds (one full interval before peer expiry), the serving lease is
/// revoked immediately even if a heartbeat RPC is still pending (section 5.6).
#[cfg(feature = "store-postgres")]
const INSTANCE_LEASE_SAFETY_BUDGET: std::time::Duration = std::time::Duration::from_secs(90);

/// Names of the six symmetric host keys kept in the keyring (`host:<name>`) in `shared` mode
/// (section 5.5), shared with `umbel-store-postgres`.
#[cfg(feature = "store-postgres")]
pub(crate) use umbel_store_postgres::HOST_KEY_NAMES;

/// Fail-closed single-mode startup marker check (`state/state-moved.json` FIRST, then
/// `state/state-move.json`), using `fs::symlink_metadata` so dangling symlinks and non-`NotFound`
/// I/O errors refuse startup instead of treating the marker as absent.
pub(crate) fn check_single_mode_markers(
    workspace: &crate::workspace::Workspace,
) -> Result<(), crate::host::HostError> {
    if workspace.is_shared_deployment() {
        return Ok(());
    }
    let state_dir = workspace.layout().state_dir();
    let cutover = state_dir.join(umbel_store_embedded::state::STATE_CUTOVER_MARKER_REL);
    match fs::symlink_metadata(&cutover) {
        Ok(_) => {
            return Err(crate::host::HostError::new(
                crate::workspace::codes::WORKSPACE_CONFIG_INVALID,
                "This workspace's host state has already been moved to a shared backend (`state/state-moved.json` exists); refusing to open in `single` mode".to_owned(),
                "Switch `[deployment] instances = \"shared\"` and `state = \"<backend>\"` in `umbel.toml` before starting the host.".to_owned(),
            ));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(crate::host::HostError::from(
                crate::workspace::WorkspaceError::unwritable(&cutover, err.to_string()),
            ));
        }
    }
    let in_progress = state_dir.join(umbel_store_embedded::state::STATE_MOVE_MARKER_REL);
    match fs::symlink_metadata(&in_progress) {
        Ok(_) => {
            return Err(crate::host::HostError::new(
                crate::workspace::codes::WORKSPACE_CONFIG_INVALID,
                "An in-progress `store-move --state` reservation (`state/state-move.json`) exists in this single-mode workspace; refusing to open or write new local state".to_owned(),
                "Finish the migration by re-running `umbel store move --state --to <backend>`, or abort an unverified move with `umbel store move-abort --state`.".to_owned(),
            ));
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(crate::host::HostError::from(
                crate::workspace::WorkspaceError::unwritable(&in_progress, err.to_string()),
            ));
        }
    }
    Ok(())
}

/// Inspect `<workspace>/state/` for any prohibited local state files or directories that must not
/// exist when `deployment.instances = "shared"` (section 5.5 & 5.6: `deployment.local_state`).
///
/// Only documented node-local artifacts of the exact expected file type are permitted:
/// - `state/cache/` and `state/locks/` (regular directories, not symlinks)
/// - `state/lock` (workspace advisory lock, regular file, not symlink)
/// - `state/state-moved.json` (completed cutover fence, regular file, not symlink)
///
/// Every other top-level entry under `state/` (including `state/keys/`, `state/shared/`,
/// `state/usage/`, `state/journal/`, `state/spaces/`, `state/journal.jsonl`,
/// `state/journal.ahead.jsonl`, `state/projection.pending`, `state/moved.json`,
/// `state/state-move.json`, symlinks, unexpected files/directories, empty prohibited directories,
/// and inspection errors) is reported as a relative path.
#[must_use]
pub(crate) fn check_local_state_empty(workspace_root: &Path) -> Vec<String> {
    let state = workspace_root.join("state");
    match fs::symlink_metadata(&state) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => {}
        Ok(_) => return vec!["state (must be a regular directory)".to_owned()],
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(err) => return vec![format!("state (inspection error: {err})")],
    }
    let entries = match fs::read_dir(&state) {
        Ok(entries) => entries,
        Err(err) => return vec![format!("state (inspection error: {err})")],
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => {
                found.push(format!("state (inspection error: {err})"));
                continue;
            }
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = format!("state/{name}");
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                found.push(format!("{rel} (inspection error: {err})"));
                continue;
            }
        };
        let ft = meta.file_type();
        match name.as_str() {
            "cache" | "locks" => {
                if ft.is_symlink() || !ft.is_dir() {
                    found.push(format!("{rel} (must be a regular directory)"));
                }
            }
            "lock" | ".gitignore" => {
                if ft.is_symlink() || !ft.is_file() {
                    found.push(format!("{rel} (must be a regular file)"));
                }
            }
            n if n == umbel_store_embedded::state::STATE_CUTOVER_MARKER_REL => {
                if ft.is_symlink() || !ft.is_file() {
                    found.push(format!("{rel} (must be a regular file)"));
                }
            }
            _ => {
                if !ft.is_symlink() && ft.is_dir() {
                    let before = found.len();
                    collect_entries(&entry.path(), &rel, &mut found);
                    // Report the prohibited directory itself even if empty (section 5.5).
                    if found.len() == before {
                        found.push(format!("{rel}/"));
                    }
                } else {
                    found.push(rel);
                }
            }
        }
    }
    found.sort();
    found
}

fn collect_entries(dir: &Path, rel: &str, out: &mut Vec<String>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) => {
            out.push(format!("{rel} (inspection error: {err})"));
            return;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => {
                out.push(format!("{rel} (inspection error: {err})"));
                continue;
            }
        };
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let child_rel = format!("{rel}/{name}");
        match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() => {
                let before = out.len();
                collect_entries(&path, &child_rel, out);
                if out.len() == before {
                    out.push(format!("{child_rel}/"));
                }
            }
            Ok(_) => out.push(child_rel),
            Err(err) => out.push(format!("{child_rel} (inspection error: {err})")),
        }
    }
}

/// Fallible shared database clock function (`PostgreSQL clock_timestamp()` in `shared` mode).
#[cfg(feature = "auth")]
pub(crate) type SharedClockFn = Arc<dyn Fn() -> Result<i64, umbel_store::StoreError> + Send + Sync>;

/// Optional backend-provided overrides for the five phase 5 hosted state stores (`nonces`,
/// `limits`, `person`, `tasks`, `usage`) plus the shared database clock (`clock_timestamp()`).
/// All fields are `None` in `single` mode (falling back to local SQLite stores under
/// `state/shared/` and `state/usage/` and the local clock) and populated from [`SharedStateHub`]
/// in `shared` mode.
#[cfg(feature = "auth")]
#[derive(Clone, Default)]
pub(crate) struct BackendStateOverrides {
    pub(crate) nonces: Option<Arc<dyn crate::shared::nonces::NonceStore>>,
    pub(crate) limits: Option<Arc<dyn crate::shared::limits::LimitStore>>,
    pub(crate) person: Option<Arc<dyn crate::shared::person::PersonStore>>,
    pub(crate) tasks: Option<Arc<dyn umbel_store::state::TaskStore>>,
    pub(crate) usage: Option<Arc<dyn crate::shared::usage::UsageStore>>,
    pub(crate) shared_clock: Option<SharedClockFn>,
    /// Pre-loaded gateway pinned JWKS shared between `deployment_config_digest` and the live
    /// gateway HTTP verifier so the keys fingerprinted at startup cannot drift from the keys
    /// served (zero TOCTOU).
    pub(crate) gateway_keys: Option<Arc<crate::auth::gateway::PinnedKeys>>,
    /// Pre-validated issuer `ca_file` root certificates shared between `deployment_config_digest`
    /// and live OAuth/OIDC TLS clients so CA rotation cannot cause peers to disagree on trusted
    /// roots under a matching digest (zero TOCTOU).
    pub(crate) issuer_cas: Option<Arc<crate::auth::fetch::PreloadedIssuerCas>>,
    /// Pre-validated HTTP listener `client_ca` X.509 DER roots shared between
    /// `deployment_config_digest` and `surfaces::http::tls` so CA rotation between host seal and
    /// listener construction cannot let a node advertise one client CA and trust another.
    pub(crate) http_client_ca_der: Option<Arc<Vec<Vec<u8>>>>,
}

#[cfg(feature = "auth")]
impl BackendStateOverrides {
    /// Nonce store for `workspace`: the shared backend's in `shared` mode, else `SqliteNonces`.
    pub(crate) fn nonces_for(
        &self,
        workspace: &crate::workspace::Workspace,
    ) -> Arc<dyn crate::shared::nonces::NonceStore> {
        match &self.nonces {
            Some(store) => Arc::clone(store),
            None => Arc::new(crate::shared::nonces::SqliteNonces::new(
                &workspace.layout().nonces_store(),
                workspace.config().store.lock_timeout_ms,
            )),
        }
    }

    /// Limit store for `workspace`: the shared backend's in `shared` mode, else `SqliteLimits`.
    pub(crate) fn limits_for(
        &self,
        workspace: &crate::workspace::Workspace,
    ) -> Result<Arc<dyn crate::shared::limits::LimitStore>, crate::workspace::WorkspaceError> {
        match &self.limits {
            Some(store) => Ok(Arc::clone(store)),
            None => Ok(Arc::new(crate::shared::limits::SqliteLimits::open(
                &workspace.layout().limits_store(),
                workspace.config().store.lock_timeout_ms,
            )?)),
        }
    }

    /// Person store for `workspace`: the shared backend's in `shared` mode, else `SqlitePerson`.
    pub(crate) fn person_for(
        &self,
        workspace: &crate::workspace::Workspace,
    ) -> Arc<dyn crate::shared::person::PersonStore> {
        match &self.person {
            Some(store) => Arc::clone(store),
            None => Arc::new(crate::shared::person::SqlitePerson::new(
                &workspace.layout().person_store(),
                workspace.config().store.lock_timeout_ms,
            )),
        }
    }

    /// Optional backend task store (`Some` in `shared` mode, `None` in `single` mode).
    pub(crate) fn tasks(&self) -> Option<Arc<dyn umbel_store::state::TaskStore>> {
        self.tasks.clone()
    }
}

/// Ref-counted serving lease state shared across all active listeners of one [`SharedStateHub`]
/// (main HTTP listener, gateway `person_server`, and stdio server) so registration happens at
/// serve time, every listener receives the same monotonic-deadline revocation signal, and
/// deregistration runs only when the final active serving owner exits.
#[cfg(feature = "store-postgres")]
#[derive(Default)]
struct ServingLeaseState {
    active_owners: usize,
    generation: u64,
    task: Option<tokio::task::JoinHandle<()>>,
    revoked_tx: Option<tokio::sync::watch::Sender<Option<String>>>,
    clean_shutdown: Option<Arc<std::sync::atomic::AtomicBool>>,
}

/// Live shared-deployment PostgreSQL host-state hub owned by a `Host` when
/// `deployment.instances = "shared"`.
#[cfg(feature = "store-postgres")]
pub(crate) struct SharedStateHub {
    ctx: PgStateContext,
    stores: PgStateStores,
    instance_id: String,
    binary_version: String,
    backend_identities: std::collections::BTreeMap<String, VerifiedBackendIdentity>,
    keyring_identity: Option<VerifiedBackendIdentity>,
    config_digest: std::sync::RwLock<String>,
    #[cfg(feature = "auth")]
    gateway_keys: Option<Arc<crate::auth::gateway::PinnedKeys>>,
    #[cfg(feature = "auth")]
    issuer_cas: Option<Arc<crate::auth::fetch::PreloadedIssuerCas>>,
    #[cfg(feature = "auth")]
    http_client_ca_der: Option<Arc<Vec<Vec<u8>>>>,
    lease_state: std::sync::Mutex<ServingLeaseState>,
    /// Serializes PostgreSQL registration and final deregistration so a late deregistration from a
    /// released generation can never delete a freshly registered serving owner's row.
    registry_op: std::sync::Mutex<()>,
    /// Whether this hub was opened strictly read-only (`workspace-doctor`), refusing serving.
    read_only: bool,
    /// Deferred startup maintenance (`catch_up_if_pending` + `erasure.drain`) executed once after
    /// peer-compatible serving lease admission and `verify_current_epoch` both succeed so an
    /// incompatible peer or failed epoch check never discards pending recovery work.
    post_admission_maintenance: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Serializes post-admission epoch reconciliation and one-shot startup maintenance so
    /// concurrent listeners wait for startup recovery to complete before serving traffic.
    startup_maintenance_lock: Arc<tokio::sync::Mutex<()>>,
}

#[cfg(feature = "store-postgres")]
impl SharedStateHub {
    /// Open and verify the `@state` PostgreSQL backend for a `shared` deployment (requiring
    /// `Full` certification, keyring separation, migrated `@state` schema, and live current epoch).
    pub(crate) fn open(
        workspace: &crate::workspace::Workspace,
        pg_hub: &PgBackendHub,
        projection: Arc<dyn Projection>,
        binary_version: String,
        #[cfg(feature = "auth")] auth_now_s: i64,
        read_only: bool,
    ) -> Result<Self, StoreError> {
        let config = workspace.config();
        let state_backend_id = config.backends.state.as_deref().ok_or_else(|| {
            StoreError::Invalid(
                "deployment.state must name a declared PostgreSQL backend in shared mode"
                    .to_owned(),
            )
        })?;
        let backend = find_backend(config, state_backend_id)?;
        let (pool, keyring, _server, _cert) = pg_hub
            .verify_backend(state_backend_id, CertificationScope::Full)
            .map_err(|err| match err {
                super::CertError::Uncertified { reason, .. } => StoreError::Invalid(format!(
                    "{}: {reason}",
                    crate::store::codes::STORE_BACKEND_UNCERTIFIED
                )),
                super::CertError::Tampered { reason, .. } => StoreError::Corrupt(reason),
                super::CertError::KeyringUnavailable { reason } => StoreError::Invalid(format!(
                    "{}: {reason}",
                    crate::store::codes::KEYRING_UNAVAILABLE
                )),
                super::CertError::Other(err) => err,
            })?;
        let naming_key = match keyring.load_long_lived_key(NAMING_KEY) {
            Ok(key) => key,
            Err(StoreError::NotFound) => {
                return Err(StoreError::Corrupt(
                    "missing `naming` key in keyring; the keyring database may be incomplete or rolled back"
                        .to_owned(),
                ));
            }
            Err(err) => return Err(err),
        };
        let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
        if !space_schema_exists(&pool, &schema)? {
            return Err(StoreError::Invalid(format!(
                "{}: @state schema is not initialized",
                crate::store::codes::STORE_SCHEMA_OUTDATED
            )));
        }
        let ctx = PgStateContext::new(
            pool,
            keyring,
            state_backend_id.to_owned(),
            schema,
            backend.rotate_hours,
        );
        let (backend_identities, keyring_identity) =
            collect_verified_backend_identities(config, pg_hub)?;
        // Verify cutover marker destination, authenticated migration receipts on `@state`, and
        // migrated host keys in the keyring BEFORE any mutating work (`verify_current_epoch()`
        // runs only after peer admission in `acquire_serving_lease`). Checking `@state` receipts
        // unconditionally protects even fresh peers without a local `state/state-moved.json`
        // against a rolled-back keyring database (Astra B1).
        ctx.key_admin().verify_authoritative_state_database()?;
        // Wrap the runtime pool with per-physical-connection authority verification (Astra #1) so
        // every newly created or reconnected connection proves authoritative primary identity and
        // `authority:fence` BEFORE its first query, while recycled connections pay zero overhead.
        let ctx = ctx.with_authority_verified_pool()?;
        verify_cutover_marker_destination(
            &workspace.layout().state_dir(),
            state_backend_id,
            ctx.schema().as_str(),
            backend_identities.get(state_backend_id),
            keyring_identity.as_ref(),
            &ctx,
        )?;
        ctx.key_admin().verify_all_move_receipt_keys()?;
        ctx.key_admin().verify_current_epoch_readonly()?;
        let stores = PgStateStores::new(ctx.clone(), projection);
        let mut rand = [0u8; 8];
        fill_random(&mut rand)?;
        let instance_id = format!("inst-{}-{}", std::process::id(), encode_hex(&rand));
        #[cfg(feature = "auth")]
        let gateway_keys = if config.auth.mode == crate::workspace::AuthMode::Gateway
            && let Some(gw) = &config.auth.gateway
        {
            Some(Arc::new(
                crate::auth::gateway::PinnedKeys::load(workspace.root(), gw).map_err(|err| {
                    StoreError::Invalid(format!(
                        "auth.gateway.keys failed to load for deployment config digest: {err}"
                    ))
                })?,
            ))
        } else {
            None
        };
        #[cfg(feature = "auth")]
        let issuer_cas = {
            let loaded = crate::auth::fetch::load_issuer_cas(config, workspace.root(), auth_now_s)
                .map_err(|err| {
                    StoreError::Invalid(format!(
                        "issuer ca_file failed to load for deployment config digest: {err}"
                    ))
                })?;
            Some(Arc::new(loaded))
        };
        #[cfg(feature = "auth")]
        let http_client_ca_der =
            load_http_tls_client_ca_der(config, workspace.root())?.map(Arc::new);
        Ok(Self {
            ctx,
            stores,
            instance_id,
            binary_version,
            backend_identities,
            keyring_identity,
            config_digest: std::sync::RwLock::new(String::new()),
            #[cfg(feature = "auth")]
            gateway_keys,
            #[cfg(feature = "auth")]
            issuer_cas,
            #[cfg(feature = "auth")]
            http_client_ca_der,
            lease_state: std::sync::Mutex::new(ServingLeaseState::default()),
            registry_op: std::sync::Mutex::new(()),
            read_only,
            post_admission_maintenance: std::sync::Mutex::new(None),
            startup_maintenance_lock: Arc::new(tokio::sync::Mutex::new(())),
        })
    }

    /// Finalize the canonical `deployment_config_digest` AFTER `plugins::load` using the EXACT
    /// manifest, schema, and `.wasm` bytes cached by `RecordingFiles` (zero TOCTOU between plugin
    /// registration and peer config fingerprinting).
    pub(crate) fn finalize_plugin_digests(
        &self,
        workspace: &crate::workspace::Workspace,
        catalog: &CompiledCatalog,
        loaded_plugin_digests: &std::collections::BTreeMap<String, serde_json::Value>,
    ) -> Result<(), StoreError> {
        let digest = deployment_config_digest(
            workspace.config(),
            workspace.root(),
            workspace.call_limits(),
            &self.backend_identities,
            self.keyring_identity.as_ref(),
            Some(catalog),
            Some(loaded_plugin_digests),
            #[cfg(feature = "auth")]
            self.gateway_keys.as_deref(),
            #[cfg(feature = "auth")]
            self.issuer_cas.as_deref(),
            #[cfg(feature = "auth")]
            self.http_client_ca_der.as_deref().map(Vec::as_slice),
        )?;
        *self
            .config_digest
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = digest;
        Ok(())
    }

    /// Bind the sealed `host:*` key bundle's digest into `config_digest` so peers holding
    /// divergent in-memory signing keys (for example after a keyring rollback) can never register
    /// together.
    pub(crate) fn bind_sealed_host_keys(&self, keys: &crate::workspace::SharedHostKeys) {
        let keys_digest = host_keys_digest(keys);
        let mut guard = self
            .config_digest
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.is_empty() {
            *guard = bind_host_keys_digest(&guard, &keys_digest);
        }
    }

    /// Underlying [`PgStateContext`].
    pub(crate) fn context(&self) -> &PgStateContext {
        &self.ctx
    }

    /// All eight PostgreSQL host-state store implementations.
    pub(crate) fn stores(&self) -> &PgStateStores {
        &self.stores
    }

    /// Key admin for `@state` epoch operations.
    #[allow(dead_code)]
    pub(crate) fn key_admin(&self) -> PgStateKeyAdmin {
        self.ctx.key_admin()
    }

    /// Deployment instance registry.
    pub(crate) fn registry(&self) -> PgDeploymentRegistry {
        self.ctx.deployment_registry()
    }

    /// Register one-shot startup maintenance to run only after peer-compatible serving admission.
    pub(crate) fn set_post_admission_maintenance(&self, f: Box<dyn FnOnce() + Send>) {
        *self
            .post_admission_maintenance
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(f);
    }

    fn take_post_admission_maintenance(&self) -> Option<Box<dyn FnOnce() + Send>> {
        self.post_admission_maintenance
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
    }

    /// Unique instance id of this running host.
    #[allow(dead_code)]
    pub(crate) fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// Canonical SHA-256 digest of this instance's shared deployment configuration.
    pub(crate) fn config_digest(&self) -> String {
        self.config_digest
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Load (creating race-safely once if absent) all six host symmetric keys from the keyring
    /// into an in-memory zeroizing bundle (section 5.5).
    pub(crate) fn load_host_keys(&self) -> Result<crate::workspace::SharedHostKeys, StoreError> {
        let load = |name: &str| -> Result<Zeroizing<Vec<u8>>, StoreError> {
            let bytes = self
                .stores
                .keys
                .ensure_key(name)
                .map_err(|e| StoreError::Io(e.to_string()))?;
            Ok(Zeroizing::new(bytes))
        };
        Ok(crate::workspace::SharedHostKeys {
            approval: load("approval")?,
            confirmation: load("confirmation")?,
            limits: load("limits")?,
            cursor: load("cursor")?,
            person: load("person")?,
            relay: load("relay")?,
        })
    }

    /// Try reading all six host symmetric keys strictly read-only from the keyring without
    /// minting any missing key or resuming any pending key destruction. Returns `Ok(None)` if any
    /// key does not exist yet (first-time bootstrap).
    pub(crate) fn try_load_host_keys_readonly(
        &self,
    ) -> Result<Option<crate::workspace::SharedHostKeys>, StoreError> {
        let read = |name: &str| -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
            Ok(self
                .stores
                .keys
                .read_key(name)
                .map_err(|e| StoreError::Io(e.to_string()))?
                .map(Zeroizing::new))
        };
        let (
            Some(approval),
            Some(confirmation),
            Some(limits),
            Some(cursor),
            Some(person),
            Some(relay),
        ) = (
            read("approval")?,
            read("confirmation")?,
            read("limits")?,
            read("cursor")?,
            read("person")?,
            read("relay")?,
        )
        else {
            return Ok(None);
        };
        Ok(Some(crate::workspace::SharedHostKeys {
            approval,
            confirmation,
            limits,
            cursor,
            person,
            relay,
        }))
    }

    /// Strictly read-only host-key load for diagnostic sealing (`workspace-doctor`): reads any
    /// existing keys without minting new ones in the keyring, falling back to an ephemeral
    /// placeholder solely so the non-serving doctor host can finish sealing.
    pub(crate) fn load_host_keys_readonly(
        &self,
    ) -> Result<crate::workspace::SharedHostKeys, StoreError> {
        let load = |name: &str| -> Result<Zeroizing<Vec<u8>>, StoreError> {
            let bytes = self
                .stores
                .keys
                .read_key(name)
                .map_err(|e| StoreError::Io(e.to_string()))?
                .unwrap_or_else(|| vec![0u8; 32]);
            Ok(Zeroizing::new(bytes))
        };
        Ok(crate::workspace::SharedHostKeys {
            approval: load("approval")?,
            confirmation: load("confirmation")?,
            limits: load("limits")?,
            cursor: load("cursor")?,
            person: load("person")?,
            relay: load("relay")?,
        })
    }

    /// Read-only preflight check verifying compatibility with all live peers without registering a
    /// live instance row (section 5.6).
    pub(crate) fn check_peers_compatible(&self) -> Result<Vec<DeploymentInstance>, StoreError> {
        let digest = self.config_digest();
        if digest.is_empty() {
            return Err(StoreError::Invalid(
                "shared deployment config digest was not finalized".to_owned(),
            ));
        }
        self.registry().check_peers_compatible(
            &self.binary_version,
            &digest,
            DEFAULT_INSTANCE_LIVE_TTL_MS,
        )
    }

    /// Verify peer compatibility and register this instance in `<state>.deployment_instances`.
    pub(crate) fn register_instance(&self) -> Result<Vec<DeploymentInstance>, StoreError> {
        if self.read_only {
            return Err(StoreError::Invalid(
                "cannot register a serving instance from a read-only diagnostic host".to_owned(),
            ));
        }
        let digest = self.config_digest();
        if digest.is_empty() {
            return Err(StoreError::Invalid(
                "shared deployment config digest was not finalized".to_owned(),
            ));
        }
        self.registry().register_instance(
            &self.instance_id,
            &self.binary_version,
            &digest,
            DEFAULT_INSTANCE_LIVE_TTL_MS,
        )
    }

    /// Refresh this instance's heartbeat in `<state>.deployment_instances` ONLY while
    /// `active_owners > 0` and `generation` still matches, serialized under `registry_op` against
    /// registration and deregistration so a late heartbeat can never run after deregister
    /// (section 5.6). Returns `Ok(false)` when the lease has already been released or superseded.
    fn heartbeat_for_generation(&self, generation: u64) -> Result<bool, StoreError> {
        let _op = self
            .registry_op
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let still_active = {
            let guard = self
                .lease_state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.active_owners > 0 && guard.generation == generation
        };
        if !still_active {
            return Ok(false);
        }
        let digest = self.config_digest();
        self.registry().heartbeat_instance(
            &self.instance_id,
            &self.binary_version,
            &digest,
            DEFAULT_INSTANCE_LIVE_TTL_MS,
        )?;
        Ok(true)
    }

    /// Acquire a live ref-counted serving lease at actual serve time: if another listener in this
    /// process already holds a live lease, joins it under `registry_op` without re-registering or
    /// risking timeout deregistration; otherwise registers against live peers under `registry_op`,
    /// anchors the monotonic 90 s safety budget to request start, starts the shared heartbeat task,
    /// and returns a cancel-safe [`SharedInstanceLease`] constructed inside the blocking closure
    /// alongside a revocation watch receiver.
    pub(crate) async fn acquire_serving_lease(
        self: &Arc<Self>,
    ) -> Result<
        (
            SharedInstanceLease,
            tokio::sync::watch::Receiver<Option<String>>,
        ),
        StoreError,
    > {
        if self.read_only {
            return Err(StoreError::Invalid(
                "cannot acquire a serving lease from a read-only diagnostic host".to_owned(),
            ));
        }
        let s = Arc::clone(self);
        let rt_handle = tokio::runtime::Handle::current();
        let reg_worker = umbel_store_postgres::enter_pg_worker();
        let (lease, rx, reg_worker) = crate::store::store_blocking(move || {
            let res = (|| {
                let _op = s
                    .registry_op
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                {
                    let mut guard = s
                        .lease_state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if guard.active_owners > 0 {
                        let tx = guard.revoked_tx.as_ref().ok_or_else(|| {
                            StoreError::invalid(
                                "shared deployment lease is missing its revocation channel",
                            )
                        })?;
                        if let Some(reason) = tx.borrow().as_ref() {
                            return Err(StoreError::invalid(reason.clone()));
                        }
                        let rx = tx.subscribe();
                        guard.active_owners = guard.active_owners.saturating_add(1);
                        let gen_id = guard.generation;
                        let lease = SharedInstanceLease {
                            shared: Arc::clone(&s),
                            generation: gen_id,
                            released: false,
                        };
                        return Ok((lease, rx));
                    }
                }
                // No active owner in this process: register fresh and deregister ONLY if this
                // unowned registration exceeded the monotonic safety budget.
                let reg_started = tokio::time::Instant::now();
                s.register_instance()?;
                if reg_started.elapsed() >= INSTANCE_LEASE_SAFETY_BUDGET {
                    let _ = s.registry().deregister_instance(&s.instance_id);
                    return Err(StoreError::Unavailable { retryable: true });
                }
                let (tx, rx) = tokio::sync::watch::channel::<Option<String>>(None);
                let mut guard = s
                    .lease_state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let gen_id = guard.generation.saturating_add(1);
                // Spawn and install the heartbeat task WHILE STILL HOLDING `registry_op` and
                // `lease_state`, BEFORE another listener can join this generation. `build_heartbeat_future`
                // constructs `HeartbeatExitWatch` BEFORE creating the async block so even if the
                // acquiring runtime drops the task before its first poll, `Drop` immediately notifies
                // any joining listener on another runtime.
                let shared_hb = Arc::clone(&s);
                let pool_on_revoke = s.ctx.pool().clone();
                let clean_shutdown = Arc::new(std::sync::atomic::AtomicBool::new(false));
                let task = rt_handle.spawn(build_heartbeat_future(
                    Arc::new(move |g| shared_hb.heartbeat_for_generation(g)),
                    Arc::new(move || pool_on_revoke.close()),
                    Arc::clone(&clean_shutdown),
                    gen_id,
                    reg_started,
                    tx.clone(),
                ));
                guard.active_owners = 1;
                guard.generation = gen_id;
                guard.revoked_tx = Some(tx);
                guard.clean_shutdown = Some(clean_shutdown);
                guard.task = Some(task);
                let lease = SharedInstanceLease {
                    shared: Arc::clone(&s),
                    generation: gen_id,
                    released: false,
                };
                Ok((lease, rx))
            })();
            drop(s);
            // Carry `reg_worker` in the final tuple element so if the caller cancels before
            // receiving the result, Rust drops `lease` (field 0) and completes deregistration
            // BEFORE `reg_worker` (field 2) decrements `in_flight`.
            res.map(|(lease, rx)| (lease, rx, reg_worker))
        })
        .await
        .map_err(|err| StoreError::Io(format!("shared instance registration task: {err}")))??;
        let ctx_post = self.ctx.clone();
        let hub_post = Arc::clone(self);
        // Run mutating epoch reconciliation (`verify_current_epoch`, which resumes any pending
        // key destruction) and deferred startup maintenance ONLY AFTER peer-compatible serving
        // lease admission has succeeded, moving the owned `startup_maintenance_lock` guard and
        // `PgWorkerGuard` INTO the blocking worker and returning `(lease_guard, post_worker)` so
        // cancelling this future drops `lease_guard` before releasing `post_worker`.
        let post_worker = umbel_store_postgres::enter_pg_worker();
        drop(reg_worker);
        let (lease, post_worker) =
            run_post_admission_locked(&self.startup_maintenance_lock, move || {
                let lease_guard = lease;
                let res = (|| {
                    ctx_post.key_admin().verify_current_epoch()?;
                    if let Some(maint) = hub_post.take_post_admission_maintenance() {
                        maint();
                    }
                    Ok(lease_guard)
                })();
                drop((ctx_post, hub_post));
                res.map(|lease_guard| (lease_guard, post_worker))
            })
            .await?;
        drop(post_worker);
        Ok((lease, rx))
    }

    fn release_owner_and_deregister(&self, generation: u64) {
        let _op = self
            .registry_op
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let should_deregister = {
            let mut guard = self
                .lease_state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.active_owners = guard.active_owners.saturating_sub(1);
            if guard.active_owners == 0 && guard.generation == generation {
                if let Some(flag) = guard.clean_shutdown.take() {
                    flag.store(true, std::sync::atomic::Ordering::Release);
                }
                if let Some(task) = guard.task.take() {
                    task.abort();
                }
                guard.revoked_tx = None;
                true
            } else {
                false
            }
        };
        if should_deregister {
            let _ = self.registry().deregister_instance(&self.instance_id);
        }
    }

    /// Build the five phase 5 hosted state store overrides backed by PostgreSQL `@state`.
    #[cfg(feature = "auth")]
    pub(crate) fn overrides(&self) -> BackendStateOverrides {
        let clock_ctx = self.ctx.clone();
        BackendStateOverrides {
            nonces: Some(Arc::new(crate::shared::nonces::BackendNonces::new(
                Arc::clone(&self.stores.nonces) as Arc<dyn umbel_store::state::NonceStore>,
            ))),
            limits: Some(Arc::new(crate::shared::limits::BackendLimits::new(
                Arc::clone(&self.stores.limits) as Arc<dyn umbel_store::state::LimitStore>,
            ))),
            person: Some(Arc::new(crate::shared::person::SqlitePerson::from_store(
                Arc::clone(&self.stores.person) as Arc<dyn umbel_store::state::PersonStore>,
            ))),
            tasks: Some(Arc::clone(&self.stores.tasks) as Arc<dyn umbel_store::state::TaskStore>),
            usage: Some(Arc::new(crate::shared::usage::BackendUsage::new(
                Arc::clone(&self.stores.usage) as Arc<dyn umbel_store::state::UsageStore>,
            ))),
            shared_clock: Some(Arc::new(move || {
                crate::store::run_off_runtime(|| clock_ctx.query_db_clock_ms())
            })),
            gateway_keys: self.gateway_keys.clone(),
            issuer_cas: self.issuer_cas.clone(),
            http_client_ca_der: self.http_client_ca_der.clone(),
        }
    }

    /// Deregister this instance on clean shutdown (only when no active serving owners hold a lease).
    pub(crate) fn deregister(&self) -> Result<(), StoreError> {
        let _op = self
            .registry_op
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let active = self
            .lease_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .active_owners;
        if active > 0 {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "cannot deregister shared instance `{}` while {active} serving listener(s) are active",
                    self.instance_id
                )),
            });
        }
        self.registry().deregister_instance(&self.instance_id)
    }
}

/// Active serving lease for a shared-deployment instance (ref-counted across main HTTP, gateway
/// `person_server`, and stdio listeners; deregisters only when the last active serving owner
/// finishes or drops; section 5.6).
#[cfg(feature = "store-postgres")]
pub(crate) struct SharedInstanceLease {
    shared: Arc<SharedStateHub>,
    generation: u64,
    released: bool,
}

#[cfg(feature = "store-postgres")]
impl SharedInstanceLease {
    /// Release this serving owner and, if it was the last active owner of its generation, stop
    /// the heartbeat task and deregister this instance asynchronously while serialized against
    /// concurrent registrations.
    pub(crate) async fn finish(mut self) {
        if !self.released {
            self.released = true;
            let shared = Arc::clone(&self.shared);
            let generation = self.generation;
            let _ = crate::store::store_blocking(move || {
                shared.release_owner_and_deregister(generation);
            })
            .await;
        }
    }
}

#[cfg(feature = "store-postgres")]
impl Drop for SharedInstanceLease {
    fn drop(&mut self) {
        if !self.released {
            self.released = true;
            let shared = Arc::clone(&self.shared);
            let generation = self.generation;
            crate::store::run_off_runtime(move || {
                shared.release_owner_and_deregister(generation);
            });
        }
    }
}

/// Run crash-leftover repair (`catch_up_if_pending` + `erasure.drain`) on single-mode hosts, or
/// defer it until after peer-compatible serving lease admission on shared hosts; skip entirely on
/// read-only diagnostic hosts (`workspace-doctor`).
///
/// Behavior by mode:
/// - **Read-only (`read_only_state = true`):** skipped completely so diagnostics never mutate state.
/// - **Shared (`shared_state = Some(_)`):** deferred onto [`SharedStateHub`] and executed once
///   inside [`SharedStateHub::acquire_serving_lease`] after peer admission succeeds (preventing an
///   incompatible peer from mutating shared state before rejection). One-shot CLI commands
///   (`umbel call` / `umbel batch`) do not acquire a serving lease and therefore skip maintenance;
///   catch-up lock contention is logged as a warning so a peer serving another surface does not
///   block admission.
/// - **Single (`shared_state = None`):** runs immediately during `seal`, propagating
///   `EventsError::Lock` as a host error and logging other catch-up errors as warnings.
pub(crate) fn schedule_or_run_startup_maintenance(
    read_only_state: bool,
    #[cfg(feature = "store-postgres")] shared_state: Option<&Arc<SharedStateHub>>,
    projector: &Arc<crate::events::Projector>,
    erasure: &Arc<crate::plugins::ErasureDrain>,
) -> Result<(), crate::host::HostError> {
    if read_only_state {
        return Ok(());
    }
    #[cfg(feature = "store-postgres")]
    if let Some(shared) = shared_state {
        let proj = Arc::clone(projector);
        let er = Arc::clone(erasure);
        shared.set_post_admission_maintenance(Box::new(move || {
            if let Err(error) = proj.catch_up_if_pending() {
                tracing::warn!("{error}");
            }
            let _ = er.drain(None, None);
        }));
        return Ok(());
    }
    match projector.catch_up_if_pending() {
        Err(crate::events::EventsError::Lock(error)) => return Err(error.into()),
        Err(error) => tracing::warn!("{error}"),
        Ok(()) => {}
    }
    let _ = crate::store::run_off_runtime(|| erasure.drain(None, None));
    Ok(())
}

/// Open [`SharedStateHub`] and load all six host keys into `workspace` during `HostBuilder::seal`
/// when `deployment.instances = "shared"`. Returns `Ok(None)` in `single` mode.
///
/// Runs `check_local_state_empty` and verifies no `store-move --state` reservation is active
/// BEFORE creating any `host:*` keys in the keyring so a refused shared startup or second
/// workspace can never strand `store-move --state` with freshly generated keys (section 5.5).
#[cfg(feature = "store-postgres")]
pub(crate) fn open_for_seal(
    workspace: &Arc<crate::workspace::Workspace>,
    stores: &crate::store::Hub,
    binary_version: String,
    #[cfg(feature = "auth")] auth_now_s: i64,
    read_only: bool,
) -> Result<Option<Arc<SharedStateHub>>, crate::host::HostError> {
    if !workspace.is_shared_deployment() {
        return Ok(None);
    }
    // Reject builds that cannot safely serve hosted `auth.mode` BEFORE opening writable shared
    // state or minting any `host:*` keyring entries (Astra Blocker 5).
    #[cfg(not(feature = "auth"))]
    if !read_only && workspace.config().auth.mode.is_hosted() {
        return Err(crate::workspace::WorkspaceError::config_invalid(
            "auth.mode",
            format!(
                "is \"{}\", which this build of umbel cannot serve safely (it was built without the `auth` feature)",
                workspace.config().auth.mode.as_str()
            ),
        )
        .into());
    }
    let leftover = check_local_state_empty(workspace.root());
    if !leftover.is_empty() {
        return Err(crate::host::HostError::new(
            crate::workspace::codes::WORKSPACE_CONFIG_INVALID,
            format!(
                "deployment.local_state: shared deployment refuses to start with local state present: {}",
                leftover.join(", ")
            ),
            "Run `umbel store move --state --to <backend>` to migrate local state to the shared backend and remove local copies."
                .to_owned(),
        ));
    }
    let ws = Arc::clone(workspace);
    let hub_stores = Arc::clone(stores);
    let shared = crate::store::run_off_runtime(move || {
        let projection: Arc<dyn Projection> = Arc::new(crate::events::HostProjection);
        let hub = SharedStateHub::open(
            &ws,
            hub_stores.pg_hub(),
            projection,
            binary_version,
            #[cfg(feature = "auth")]
            auth_now_s,
            read_only,
        )?;
        // Stay strictly read-only during `open_for_seal`: writable hosts always take the
        // read-only `StartupKeyLoadFence` in `finalize_for_seal` before loading existing keys
        // (or checking peer compatibility before bootstrapping missing keys), and mutating
        // `verify_current_epoch()` (destruction resumption) runs only AFTER peer-compatible
        // admission in `acquire_serving_lease`.
        ws.set_shared_event_log(
            Arc::clone(&hub.stores().events) as Arc<dyn umbel_store::state::EventLog>
        );
        Ok::<_, StoreError>(Arc::new(hub))
    })
    .map_err(|err| {
        let cmd = crate::store::command_error(&err);
        crate::host::HostError::new(
            &cmd.code,
            format!("Cannot open shared deployment state backend: {}", cmd.message),
            cmd.suggestion.unwrap_or_else(|| {
                "Run `umbel call store-init` and `umbel call store-certify` on the state backend, then retry.".to_owned()
            }),
        )
        .with_retryable(cmd.retryable.unwrap_or(false))
    })?;
    Ok(Some(shared))
}

/// Finalize the shared deployment's canonical `config_digest` right after `plugins::load` so it
/// binds the exact manifest, schema, and component bytes loaded into the registry (zero TOCTOU),
/// and load shared host keys without mutating shared key state for incompatible peers.
#[cfg(feature = "store-postgres")]
pub(crate) fn finalize_for_seal(
    shared_state: Option<&Arc<SharedStateHub>>,
    workspace: &crate::workspace::Workspace,
    catalog: &CompiledCatalog,
    loaded_plugin_digests: &std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<(), crate::host::HostError> {
    let Some(shared) = shared_state else {
        return Ok(());
    };
    shared
        .finalize_plugin_digests(workspace, catalog, loaded_plugin_digests)
        .map_err(|err| {
            let cmd = crate::store::command_error(&err);
            crate::host::HostError::new(
                &cmd.code,
                format!("Cannot compute shared deployment config digest: {}", cmd.message),
                cmd.suggestion.unwrap_or_else(|| {
                    "Verify all configured backends, gateway keys, issuer CA files, and plugins are readable.".to_owned()
                }),
            )
            .with_retryable(cmd.retryable.unwrap_or(false))
        })?;
    let hub = Arc::clone(shared);
    let keys = crate::store::run_off_runtime(move || {
        if hub.read_only {
            return hub.load_host_keys_readonly();
        }
        // Always acquire the read-only `StartupKeyLoadFence` for writable hosts BEFORE loading or
        // minting host keys so an active `store-move --state` reservation ALWAYS blocks writable
        // CLI/server hosts even after all six host keys have been imported mid-copy (Astra B1).
        let startup_fence = hub.registry().acquire_startup_key_fence()?;
        // Re-verify all durable `@state` migration receipts and `host-keys:sealed` anchors against
        // the keyring under `StartupKeyLoadFence` BEFORE loading or bootstrapping keys.
        hub.context().key_admin().verify_all_move_receipt_keys()?;
        let keys = if let Some(existing) = hub.try_load_host_keys_readonly()?
            && hub.registry().has_sealed_keys_anchor()?
        {
            existing
        } else {
            // Slow path: either one or more `host:*` keys are missing, OR all six exist from a
            // crashed bootstrap / `store-move --state` before `host-keys:sealed` was committed.
            // Acquire ONLY the exclusive `deployment-instances` advisory lock FIRST, then re-verify
            // anchors and re-read keys under the lock so concurrent cold-starting peers admit each
            // other cleanly and a crashed bootstrap heals its missing anchor (Opus B1 + I1; Astra B2 + B3).
            let bootstrap_lock = hub.registry().acquire_host_key_bootstrap_lock()?;
            bootstrap_lock.reconcile_pending_host_key_rotation(hub.context())?;
            bootstrap_lock.verify_all_move_receipt_keys(hub.context())?;
            if let Some(existing) = hub.try_load_host_keys_readonly()? {
                // Safe to heal a missing anchor after a crash between key 6 and anchor commit:
                // any already-serving peer carries `host_keys_digest` inside `config_digest`, so
                // a mismatched keyring bundle still fails admission at `register_instance`.
                if !bootstrap_lock.has_sealed_keys_anchor(hub.context())? {
                    bootstrap_lock.record_sealed_keys_and_release(
                        hub.context(),
                        &host_keys_digest_map(&existing),
                    )?;
                } else {
                    bootstrap_lock.release();
                }
                existing
            } else {
                bootstrap_lock.assert_can_bootstrap_missing_keys(
                    hub.context(),
                    DEFAULT_INSTANCE_LIVE_TTL_MS,
                )?;
                let keys = hub.load_host_keys()?;
                bootstrap_lock
                    .record_sealed_keys_and_release(hub.context(), &host_keys_digest_map(&keys))?;
                keys
            }
        };
        startup_fence.release();
        hub.bind_sealed_host_keys(&keys);
        Ok(keys)
    })
    .map_err(|err| {
        let cmd = crate::store::command_error(&err);
        crate::host::HostError::new(
            &cmd.code,
            format!("Cannot load shared deployment host keys: {}", cmd.message),
            cmd.suggestion.unwrap_or_else(|| {
                "Ensure every instance in this shared deployment runs compatible configuration and binary version (section 5.6).".to_owned()
            }),
        )
        .with_retryable(cmd.retryable.unwrap_or(false))
    })?;
    workspace.set_shared_keys(keys)?;
    Ok(())
}

#[cfg(feature = "store-postgres")]
struct HeartbeatExitWatch {
    tx: tokio::sync::watch::Sender<Option<String>>,
    on_revoke: Arc<dyn Fn() + Send + Sync>,
    clean_shutdown: Arc<std::sync::atomic::AtomicBool>,
    clean_exit: bool,
}

#[cfg(feature = "store-postgres")]
impl HeartbeatExitWatch {
    fn new(
        tx: tokio::sync::watch::Sender<Option<String>>,
        on_revoke: Arc<dyn Fn() + Send + Sync>,
        clean_shutdown: Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        Self {
            tx,
            on_revoke,
            clean_shutdown,
            clean_exit: false,
        }
    }

    fn revoke(&self, reason: String) {
        (self.on_revoke)();
        let _ = self.tx.send(Some(reason));
    }

    fn disarm(&mut self) {
        self.clean_exit = true;
    }
}

#[cfg(feature = "store-postgres")]
impl Drop for HeartbeatExitWatch {
    fn drop(&mut self) {
        if !self.clean_exit
            && !self
                .clean_shutdown
                .load(std::sync::atomic::Ordering::Acquire)
            && self.tx.borrow().is_none()
        {
            (self.on_revoke)();
            let _ = self.tx.send(Some(
                "shared deployment heartbeat task exited unexpectedly".to_owned(),
            ));
        }
    }
}

#[cfg(feature = "store-postgres")]
fn build_heartbeat_future(
    heartbeat_fn: Arc<dyn Fn(u64) -> Result<bool, StoreError> + Send + Sync>,
    on_revoke: Arc<dyn Fn() + Send + Sync>,
    clean_shutdown: Arc<std::sync::atomic::AtomicBool>,
    gen_id: u64,
    reg_started: tokio::time::Instant,
    tx: tokio::sync::watch::Sender<Option<String>>,
) -> impl std::future::Future<Output = ()> + Send + 'static {
    // Construct `HeartbeatExitWatch` BEFORE creating the `async move` future so it lives inside
    // the future's initial state and fires `Drop` even if the spawned task is dropped before its
    // very first poll.
    let mut exit_watch = HeartbeatExitWatch::new(tx, on_revoke, clean_shutdown);
    async move {
        // Anchor deadline strictly to monotonic request start, NEVER response arrival.
        let mut last_confirmed = reg_started;
        let mut next_heartbeat = tokio::time::Instant::now() + INSTANCE_HEARTBEAT_INTERVAL;
        loop {
            let deadline = last_confirmed + INSTANCE_LEASE_SAFETY_BUDGET;
            tokio::select! {
                biased;
                () = tokio::time::sleep_until(deadline) => {
                    let reason = format!(
                        "shared deployment lease exceeded monotonic renewal deadline ({}s without confirmed heartbeat)",
                        INSTANCE_LEASE_SAFETY_BUDGET.as_secs()
                    );
                    tracing::error!("{reason}");
                    exit_watch.revoke(reason);
                    break;
                }
                () = tokio::time::sleep_until(next_heartbeat) => {}
            }
            let hb_started = tokio::time::Instant::now();
            let hb_fn = Arc::clone(&heartbeat_fn);
            let hb = crate::store::store_blocking(move || hb_fn(gen_id));
            let deadline = last_confirmed + INSTANCE_LEASE_SAFETY_BUDGET;
            tokio::select! {
                biased;
                () = tokio::time::sleep_until(deadline) => {
                    let reason = format!(
                        "shared deployment lease exceeded monotonic renewal deadline ({}s while heartbeat was pending)",
                        INSTANCE_LEASE_SAFETY_BUDGET.as_secs()
                    );
                    tracing::error!("{reason}");
                    exit_watch.revoke(reason);
                    break;
                }
                res = hb => {
                    match res {
                        Ok(Ok(false)) => {
                            // Lease was cleanly released or superseded by a newer generation.
                            exit_watch.disarm();
                            break;
                        }
                        Ok(Ok(true)) => {
                            if hb_started.elapsed() >= INSTANCE_LEASE_SAFETY_BUDGET {
                                let reason = format!(
                                    "shared deployment heartbeat acknowledgment arrived outside monotonic safety budget ({}s)",
                                    INSTANCE_LEASE_SAFETY_BUDGET.as_secs()
                                );
                                tracing::error!("{reason}");
                                exit_watch.revoke(reason);
                                break;
                            }
                            last_confirmed = hb_started;
                            next_heartbeat = tokio::time::Instant::now()
                                + INSTANCE_HEARTBEAT_INTERVAL;
                        }
                        Ok(Err(
                            err @ (StoreError::Invalid(_)
                            | StoreError::Corrupt(_)
                            | StoreError::Conflict { .. }),
                        )) => {
                            let reason = format!(
                                "shared deployment lease revoked by authority, compatibility, or integrity failure: {err}"
                            );
                            tracing::error!("{reason}");
                            exit_watch.revoke(reason);
                            break;
                        }
                        Ok(Err(err)) => {
                            tracing::warn!(%err, "shared deployment heartbeat failed");
                            next_heartbeat = tokio::time::Instant::now()
                                + INSTANCE_HEARTBEAT_INTERVAL;
                        }
                        Err(err) => {
                            tracing::warn!(%err, "shared deployment heartbeat task failed");
                            next_heartbeat = tokio::time::Instant::now()
                                + INSTANCE_HEARTBEAT_INTERVAL;
                        }
                    }
                }
            }
        }
    }
}

/// Attach hosted approval nonce store and, in shared PostgreSQL deployments, the shared DB clock
/// (`clock_timestamp()`) so approval issuance/expiry and PostgreSQL nonce retirement always use
/// the same authoritative clock (Astra B3).
#[cfg(feature = "auth")]
pub(crate) fn attach_shared_approval_options(
    options: afd::ApprovalMiddlewareOptions,
    workspace: &crate::workspace::Workspace,
    state_overrides: &BackendStateOverrides,
) -> Result<afd::ApprovalMiddlewareOptions, crate::host::HostError> {
    if !workspace.config().auth.mode.is_hosted() {
        return Ok(options);
    }
    let options = options.with_nonce_store(crate::shared::nonces::SharedApprovalNonces::new(
        state_overrides.nonces_for(workspace),
    ));
    #[cfg(feature = "store-postgres")]
    let options = if let Some(shared_clock) = &state_overrides.shared_clock {
        options.with_clock(crate::shared::tasks::SharedDbClock::new_exact(Arc::clone(
            shared_clock,
        ))?)
    } else {
        options
    };
    Ok(options)
}

#[cfg(feature = "store-postgres")]
fn verify_cutover_marker_destination(
    state_dir: &Path,
    state_backend_id: &str,
    schema: &str,
    target_identity: Option<&VerifiedBackendIdentity>,
    keyring_identity: Option<&VerifiedBackendIdentity>,
    ctx: &PgStateContext,
) -> Result<(), StoreError> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CutoverMarkerCheck {
        move_id: String,
        completed: bool,
        schema: String,
        target_system_id: String,
        target_database: String,
        keyring_system_id: String,
        keyring_database: String,
        #[serde(default)]
        migrated_keys: std::collections::BTreeMap<String, String>,
    }

    let path = state_dir.join(umbel_store_embedded::state::STATE_CUTOVER_MARKER_REL);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(StoreError::Io(format!("stat {}: {e}", path.display()))),
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err(StoreError::Invalid(format!(
                "{} must be a regular file",
                path.display()
            )));
        }
        Ok(_) => {}
    }
    let raw =
        fs::read(&path).map_err(|e| StoreError::Io(format!("read {}: {e}", path.display())))?;
    let marker: CutoverMarkerCheck = serde_json::from_slice(&raw).map_err(|e| {
        StoreError::Corrupt(format!(
            "malformed state/state-moved.json cutover marker: {e}"
        ))
    })?;
    if !marker.completed || marker.move_id.is_empty() {
        return Err(StoreError::Corrupt(
            "state/state-moved.json is not marked completed or lacks moveId".to_owned(),
        ));
    }
    if marker.schema != schema {
        return Err(StoreError::Corrupt(format!(
            "state/state-moved.json records @state schema `{}`, which does not match configured shared backend `{state_backend_id}` schema `{schema}`",
            marker.schema
        )));
    }
    if let Some(target) = target_identity
        && (marker.target_system_id != target.system_identifier
            || marker.target_database != target.database)
    {
        return Err(StoreError::Corrupt(format!(
            "state/state-moved.json records target ({}, db `{}`), which does not match configured shared backend `{state_backend_id}` ({}, db `{}`)",
            marker.target_system_id,
            marker.target_database,
            target.system_identifier,
            target.database
        )));
    }
    if let Some(kr) = keyring_identity
        && (marker.keyring_system_id != kr.system_identifier
            || marker.keyring_database != kr.database)
    {
        return Err(StoreError::Corrupt(format!(
            "state/state-moved.json records keyring ({}, db `{}`), which does not match configured keyring ({}, db `{}`)",
            marker.keyring_system_id, marker.keyring_database, kr.system_identifier, kr.database
        )));
    }
    // Verify PostgreSQL still holds the authenticated `move-receipt:<moveId>` row on an
    // authority-verified dedicated connection so restoring a pre-migration snapshot with matching
    // database identities fails closed before serving.
    let ownership = ctx
        .key_admin()
        .inspect_state_move_ownership(&marker.move_id)?;
    if !ownership.receipt_exists_for_us {
        return Err(StoreError::Corrupt(format!(
            "state/state-moved.json records cutover move `{}` whose authenticated migration receipt is missing from `{state_backend_id}` (the backend may have been restored to a pre-migration snapshot)",
            marker.move_id
        )));
    }
    // Verify every host key that was migrated into the keyring is still present with its
    // receipt-bound SHA-256 fingerprint — UNLESS `@state`'s authenticated `host-keys:sealed`
    // anchor explicitly supersedes this move receipt after a subsequent `store-rekey hostKeys=true`
    // (the live keyring is still verified against `host-keys:sealed` by `verify_all_move_receipt_keys`).
    if !ctx
        .key_admin()
        .is_move_receipt_superseded(&marker.move_id)?
    {
        umbel_store_postgres::verify_migrated_keys_in_keyring_map(
            ctx,
            &marker.migrated_keys,
            "state/state-moved.json",
        )?;
    }
    Ok(())
}

#[cfg(feature = "store-postgres")]
async fn run_post_admission_locked<T, F>(
    lock: &Arc<tokio::sync::Mutex<()>>,
    work: F,
) -> Result<T, StoreError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, StoreError> + Send + 'static,
{
    let maint_guard = Arc::clone(lock).lock_owned().await;
    crate::store::store_blocking(move || {
        let _maint_guard = maint_guard;
        work()
    })
    .await
    .map_err(|err| StoreError::Io(format!("shared startup maintenance task: {err}")))?
}

#[cfg(all(test, feature = "store-postgres"))]
#[path = "state_tests.rs"]
mod heartbeat_exit_watch_tests;
