//! PostgreSQL connections, TLS (`verify-full`), SCRAM-SHA-256 channel binding, Unix socket auth
//! enforcement, role separation, bounded connection pooling, session settings, server version
//! checks and `backends.pooling` (phase 6 specification, sections 4.1 and 4.2; D135).

use std::fmt;
use std::future::Future;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use deadpool::Runtime as DeadpoolRuntime;
use deadpool::managed::{
    Manager as ManagedManager, Metrics as ManagedMetrics, Object as ManagedObject,
    Pool as ManagedPool, RecycleError, RecycleResult,
};
use rustls::ClientConfig;
use rustls::RootCertStore;
use rustls::client::WebPkiServerVerifier;
use rustls_pki_types::CertificateDer;
use rustls_pki_types::pem::PemObject;
#[cfg(unix)]
use tokio::net::UnixStream;
use tokio_postgres::Client;
#[cfg(unix)]
use tokio_postgres::NoTls;
use tokio_postgres::config::{ChannelBinding, SslMode};
use umbel_store::{ServerInfo, StoreError};
use zeroize::Zeroizing;

use crate::connect_tcp::connect_tcp_raw;
use crate::error::{map_pg_error, map_pool_error};
use crate::runtime::PgRuntime;
use crate::schema::validate_pg_name;
#[cfg(unix)]
use crate::socket_guard::{SocketAuthGuard, SocketAuthPolicy, check_socket_dir_permissions};

/// Minimum supported PostgreSQL major version (section 4.1, D135).
pub const MIN_SUPPORTED_MAJOR: u32 = 16;

/// Supported PostgreSQL majors (section 4.1, amended by step 3 for PostgreSQL 19 GA).
pub const SUPPORTED_MAJORS: &[u32] = &[16, 17, 18, 19];

/// Default connection pool size (`backends.<id>.pool_size`, section 2.1).
pub const DEFAULT_POOL_SIZE: usize = 16;

/// Default `statement_timeout` in milliseconds (section 2.1).
pub const DEFAULT_STATEMENT_TIMEOUT_MS: u64 = 15_000;

/// Default `lock_timeout` in milliseconds (section 4.2).
pub const DEFAULT_LOCK_TIMEOUT_MS: u64 = 5_000;

/// Default `idle_in_transaction_session_timeout` in milliseconds (section 4.2).
pub const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS: u64 = 30_000;

/// Upstream PostgreSQL end-of-life dates (YYYY, MM, DD) from PostgreSQL's versioning policy
/// (section 4.1, trajectory refresh, amended by step 3 for PostgreSQL 19 GA on 2026-11-19).
const POSTGRES_EOL_TABLE: &[(u32, (i32, u8, u8))] = &[
    (16, (2028, 11, 9)),
    (17, (2029, 11, 8)),
    (18, (2030, 11, 14)),
    (19, (2031, 11, 19)),
];

/// Fixed advisory-lock class id for the `backends.pooling` probe.
const POOLING_PROBE_CLASS_ID: i32 = 0x554d_4250; // "UMBP"

/// Where a PostgreSQL connection goes (section 2.1 and 4.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PgEndpoint {
    /// TCP connection: always TLS 1.2/1.3 (`verify-full`) with SCRAM-SHA-256 + channel binding.
    Tcp {
        /// Host name or IP address (never contains `/`).
        host: String,
        /// TCP port (1 to 65535).
        port: u16,
    },
    /// Local Unix domain socket directory (SCRAM or peer authentication).
    Socket {
        /// Absolute directory containing `.s.PGSQL.<port>`.
        dir: PathBuf,
        /// Socket port number; defaults to 5432 when `None`.
        port: Option<u16>,
    },
}

impl PgEndpoint {
    /// Canonical endpoint key identifying the provisioned primary target independently of copied
    /// database bytes (attaching host machine identity on host-local socket and loopback endpoints).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Invalid`] if the endpoint identity cannot be resolved.
    pub fn canonical_key(&self) -> Result<String, StoreError> {
        crate::keyring::canonical_endpoint_with_ip(self, None, None)
    }
}

/// Credentials for one PostgreSQL role; redacted in `Debug` and zeroized on drop here.
///
/// Note: when passed into a [`PgPool`], `tokio_postgres::Config` keeps its own internal password
/// copy inside the pool `Manager` for the pool's lifetime and does not zeroize that copy on drop.
#[derive(Clone)]
pub struct PgRoleCredentials {
    user: String,
    password: Option<Zeroizing<String>>,
}

impl fmt::Debug for PgRoleCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgRoleCredentials")
            .field("user", &self.user)
            .field("has_password", &self.password.is_some())
            .finish()
    }
}

impl PgRoleCredentials {
    /// Credentials with a password (required over TCP; enforces SCRAM-only on Unix sockets).
    #[must_use]
    pub fn with_password(user: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            user: user.into(),
            password: Some(Zeroizing::new(password.into())),
        }
    }

    /// Credentials without a password (peer authentication over a Unix socket only).
    #[must_use]
    pub fn peer(user: impl Into<String>) -> Self {
        Self {
            user: user.into(),
            password: None,
        }
    }

    /// Role name.
    #[must_use]
    pub fn user(&self) -> &str {
        &self.user
    }
}

/// Which Umbel PostgreSQL role a configuration intends to connect as (section 4.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PgRole {
    /// Least-privilege runtime role used by `serve` and certification.
    Runtime,
    /// Schema-owning admin role used only by schema-changing CLI commands (`store-init`, etc.).
    Admin,
}

/// Validated connection configuration for one PostgreSQL role (sections 2.1 and 4.2).
#[derive(Debug, Clone)]
pub struct PgConnectConfig {
    endpoint: PgEndpoint,
    database: String,
    credentials: PgRoleCredentials,
    role: PgRole,
    ca_file: Option<PathBuf>,
    pool_size: usize,
    statement_timeout_ms: u64,
    lock_timeout_ms: u64,
    idle_in_transaction_session_timeout_ms: u64,
    #[cfg(any(test, feature = "testkit"))]
    host_identity_override: Option<String>,
    #[cfg(any(test, feature = "testkit"))]
    endpoint_identity_override: Option<(String, Option<IpAddr>)>,
}

impl PgConnectConfig {
    /// Create a runtime-role connection configuration with spec defaults.
    #[must_use]
    pub fn runtime(
        endpoint: PgEndpoint,
        database: impl Into<String>,
        credentials: PgRoleCredentials,
    ) -> Self {
        Self::new(endpoint, database, credentials, PgRole::Runtime)
    }

    /// Create an admin-role connection configuration with spec defaults.
    #[must_use]
    pub fn admin(
        endpoint: PgEndpoint,
        database: impl Into<String>,
        credentials: PgRoleCredentials,
    ) -> Self {
        Self::new(endpoint, database, credentials, PgRole::Admin)
    }

    fn new(
        endpoint: PgEndpoint,
        database: impl Into<String>,
        credentials: PgRoleCredentials,
        role: PgRole,
    ) -> Self {
        Self {
            endpoint,
            database: database.into(),
            credentials,
            role,
            ca_file: None,
            pool_size: DEFAULT_POOL_SIZE,
            statement_timeout_ms: DEFAULT_STATEMENT_TIMEOUT_MS,
            lock_timeout_ms: DEFAULT_LOCK_TIMEOUT_MS,
            idle_in_transaction_session_timeout_ms: DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
            #[cfg(any(test, feature = "testkit"))]
            host_identity_override: None,
            #[cfg(any(test, feature = "testkit"))]
            endpoint_identity_override: None,
        }
    }

    /// Test-only override for the machine identity attached to host-local endpoints (simulating
    /// two physical hosts using identical `/run/postgresql` or loopback endpoints; Astra B2).
    #[cfg(any(test, feature = "testkit"))]
    #[must_use]
    pub fn with_host_identity_override(mut self, id: impl Into<String>) -> Self {
        self.host_identity_override = Some(id.into());
        self
    }

    /// Test-only override for the logical TCP `(host, peer_ip)` fed into endpoint locality
    /// classification (testing remote session poolers vs direct loopback DNS aliases against a
    /// local PostgreSQL test cluster; Astra B4).
    #[cfg(any(test, feature = "testkit"))]
    #[must_use]
    pub fn with_endpoint_identity_override(
        mut self,
        logical_host: impl Into<String>,
        peer_ip: Option<IpAddr>,
    ) -> Self {
        self.endpoint_identity_override = Some((logical_host.into(), peer_ip));
        self
    }

    pub(crate) fn canonical_endpoint_for_peer_ip(
        &self,
        peer_ip: Option<IpAddr>,
    ) -> Result<String, StoreError> {
        #[cfg(any(test, feature = "testkit"))]
        let ov = self.host_identity_override.as_deref();
        #[cfg(not(any(test, feature = "testkit")))]
        let ov: Option<&str> = None;
        #[cfg(any(test, feature = "testkit"))]
        if let Some((ref logical_host, override_ip)) = self.endpoint_identity_override
            && let PgEndpoint::Tcp { port, .. } = &self.endpoint
        {
            let synthetic = PgEndpoint::Tcp {
                host: logical_host.clone(),
                port: *port,
            };
            return crate::keyring::canonical_endpoint_with_ip(&synthetic, ov, override_ip);
        }
        crate::keyring::canonical_endpoint_with_ip(&self.endpoint, ov, peer_ip)
    }

    /// Trust ONLY the root certificates in `ca_file`, never the platform's roots (section 2.1/4.2).
    /// Pools cache the validated TLS config; changes to `ca_file` or the platform trust store take
    /// effect only after the pool is rebuilt or the process restarts.
    #[must_use]
    pub fn with_ca_file(mut self, ca_file: impl Into<PathBuf>) -> Self {
        self.ca_file = Some(ca_file.into());
        self
    }

    /// Set the bounded connection pool size (1 to 256).
    #[must_use]
    pub fn with_pool_size(mut self, pool_size: usize) -> Self {
        self.pool_size = pool_size;
        self
    }

    /// Set `statement_timeout` in milliseconds (1 000 to 600 000).
    #[must_use]
    pub fn with_statement_timeout_ms(mut self, ms: u64) -> Self {
        self.statement_timeout_ms = ms;
        self
    }

    /// Set `lock_timeout`, pool wait timeout, and handshake timeout bound (100 to 600 000 ms).
    #[must_use]
    pub fn with_lock_timeout_ms(mut self, ms: u64) -> Self {
        self.lock_timeout_ms = ms;
        self
    }

    /// Set `idle_in_transaction_session_timeout` in milliseconds (1 000 to 1 800 000).
    #[must_use]
    pub fn with_idle_in_transaction_session_timeout_ms(mut self, ms: u64) -> Self {
        self.idle_in_transaction_session_timeout_ms = ms;
        self
    }

    /// Which role this configuration connects as.
    #[must_use]
    pub fn role(&self) -> PgRole {
        self.role
    }

    /// Database name.
    #[must_use]
    pub fn database(&self) -> &str {
        &self.database
    }

    /// Role user name.
    #[must_use]
    pub fn user(&self) -> &str {
        self.credentials.user()
    }

    /// Full connection + TLS + authentication handshake timeout.
    fn handshake_timeout(&self) -> Duration {
        Duration::from_millis(self.lock_timeout_ms)
    }

    /// Configured `lock_timeout` in milliseconds.
    #[must_use]
    pub(crate) fn lock_timeout_ms(&self) -> u64 {
        self.lock_timeout_ms
    }

    /// Validate every connection parameter before touching the network.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if any field violates sections 2.1 or 4.2.
    pub fn validate(&self) -> Result<(), StoreError> {
        validate_pg_name("database", &self.database)?;
        validate_pg_name("user", &self.credentials.user)?;
        if !(1..=256).contains(&self.pool_size) {
            return Err(StoreError::invalid("pool_size must be between 1 and 256"));
        }
        if !(1_000..=600_000).contains(&self.statement_timeout_ms) {
            return Err(StoreError::invalid(
                "statement_timeout_ms must be between 1000 and 600000",
            ));
        }
        if !(100..=600_000).contains(&self.lock_timeout_ms) {
            return Err(StoreError::invalid(
                "lock_timeout_ms must be between 100 and 600000",
            ));
        }
        if !(1_000..=1_800_000).contains(&self.idle_in_transaction_session_timeout_ms) {
            return Err(StoreError::invalid(
                "idle_in_transaction_session_timeout_ms must be between 1000 and 1800000",
            ));
        }
        match &self.endpoint {
            PgEndpoint::Tcp { host, port } => {
                if host.is_empty()
                    || host.len() > 253
                    || !host.bytes().all(|b| b.is_ascii_graphic())
                    || host.contains('/')
                {
                    return Err(StoreError::invalid(
                        "host must be 1 to 253 visible ASCII characters with no `/`",
                    ));
                }
                if *port == 0 {
                    return Err(StoreError::invalid("port must be between 1 and 65535"));
                }
                if self.credentials.password.is_none() {
                    return Err(StoreError::invalid(
                        "TCP connections require a SCRAM-SHA-256 password",
                    ));
                }
            }
            PgEndpoint::Socket { dir, port } => {
                if !dir.is_absolute() {
                    return Err(StoreError::invalid(
                        "Unix socket directory must be an absolute path",
                    ));
                }
                if matches!(port, Some(0)) {
                    return Err(StoreError::invalid("port must be between 1 and 65535"));
                }
            }
        }
        Ok(())
    }

    fn build_tokio_config(&self) -> Result<tokio_postgres::Config, StoreError> {
        self.validate()?;
        let mut pg = tokio_postgres::Config::new();
        pg.application_name("umbel");
        pg.dbname(&self.database);
        pg.user(&self.credentials.user);
        if let Some(password) = &self.credentials.password {
            pg.password(password.as_str());
        }
        pg.connect_timeout(self.handshake_timeout());
        // Set all mandatory session parameters atomically at startup (section 4.2).
        let options = format!(
            "-c statement_timeout={} -c lock_timeout={} -c idle_in_transaction_session_timeout={} -c plan_cache_mode=force_generic_plan -c search_path=pg_catalog,\\ pg_temp",
            self.statement_timeout_ms,
            self.lock_timeout_ms,
            self.idle_in_transaction_session_timeout_ms
        );
        pg.options(&options);
        match &self.endpoint {
            PgEndpoint::Tcp { host, port } => {
                pg.host(host);
                pg.port(*port);
                pg.ssl_mode(SslMode::Require);
                pg.channel_binding(ChannelBinding::Require);
            }
            PgEndpoint::Socket { dir, port } => {
                #[cfg(unix)]
                {
                    pg.host_path(dir);
                    pg.port(port.unwrap_or(5432));
                    pg.ssl_mode(SslMode::Disable);
                    pg.channel_binding(ChannelBinding::Disable);
                }
                #[cfg(not(unix))]
                {
                    let _ = (dir, port);
                    return Err(StoreError::Unsupported(
                        "Unix domain sockets are only supported on Unix".to_owned(),
                    ));
                }
            }
        }
        Ok(pg)
    }
}

/// Build a strict TLS 1.2/1.3 `rustls::ClientConfig` on the explicit `aws-lc-rs` provider
/// enforcing `verify-full` certificate and hostname/IP verification (section 4.2). Pools cache the
/// resulting config, so `ca_file` or trust-store changes require a pool rebuild or process restart.
fn build_rustls_config(ca_file: Option<&Path>) -> Result<ClientConfig, StoreError> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let builder = ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .map_err(|error| StoreError::Invalid(format!("cannot configure TLS versions: {error}")))?;
    let verifier: Arc<dyn rustls::client::danger::ServerCertVerifier> = if let Some(path) = ca_file
    {
        let mut roots = RootCertStore::empty();
        let pem = crate::file_guard::read_regular_file_capped(path, 4 * 1024 * 1024, "ca_file")?;
        let iter = CertificateDer::pem_slice_iter(&pem);
        for cert in iter {
            let der = cert.map_err(|error| {
                StoreError::Invalid(format!(
                    "invalid PEM certificate in ca_file {}: {error}",
                    path.display()
                ))
            })?;
            roots.add(der).map_err(|error| {
                StoreError::Invalid(format!(
                    "unusable root certificate in ca_file {}: {error}",
                    path.display()
                ))
            })?;
        }
        if roots.is_empty() {
            return Err(StoreError::Invalid(format!(
                "ca_file {} contains no certificates",
                path.display()
            )));
        }
        WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
            .build()
            .map_err(|error| {
                StoreError::Invalid(format!("cannot build TLS certificate verifier: {error}"))
            })?
    } else {
        Arc::new(
            rustls_platform_verifier::Verifier::new(provider).map_err(|error| {
                StoreError::Invalid(format!("cannot build platform TLS verifier: {error}"))
            })?,
        )
    };
    let mut cfg = builder
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    // Disable TLS session resumption so every reconnect on a cached pool config does a full verified handshake.
    cfg.resumption = rustls::client::Resumption::disabled();
    Ok(cfg)
}

/// Per-physical-connection authority verifier invoked once inside [`PgConnectionManager::create`]
/// before a newly established or reconnected PostgreSQL connection enters the pool (Astra #1).
pub type ConnectionAuthorityCheck = Arc<
    dyn Fn(
            &mut Client,
            Option<IpAddr>,
        ) -> Pin<Box<dyn Future<Output = Result<(), StoreError>> + Send + '_>>
        + Send
        + Sync,
>;

/// Custom `deadpool` manager creating connections via [`connect_raw_client`] (preserving TLS
/// `verify-full`, SCRAM channel binding, Unix socket `SocketAuthGuard`, and exact socket
/// `peer_ip`) and running an optional per-physical-connection authority fence check before first
/// use, with zero per-query recycle overhead (`!client.is_closed()`). Caches `rustls_cfg` per pool,
/// so `ca_file` or trust-store changes take effect only after a pool rebuild or process restart.
pub struct PgConnectionManager {
    config: PgConnectConfig,
    rustls_cfg: Option<rustls::ClientConfig>,
    authority_check: Option<ConnectionAuthorityCheck>,
}

impl ManagedManager for PgConnectionManager {
    type Type = Client;
    type Error = StoreError;

    async fn create(&self) -> Result<Client, StoreError> {
        let (mut client, peer_ip) =
            connect_raw_client(&self.config, self.rustls_cfg.clone()).await?;
        if let Some(check) = &self.authority_check {
            check(&mut client, peer_ip).await?;
        }
        Ok(client)
    }

    async fn recycle(
        &self,
        client: &mut Client,
        _metrics: &ManagedMetrics,
    ) -> RecycleResult<StoreError> {
        if client.is_closed() {
            return Err(RecycleError::Message("postgresql connection closed".into()));
        }
        Ok(())
    }
}

/// Underlying `deadpool` pool type backed by [`PgConnectionManager`].
pub type ManagedPgPool = ManagedPool<PgConnectionManager>;
/// Checked-out pooled PostgreSQL client backed by [`PgConnectionManager`].
pub type PooledPgClient = ManagedObject<PgConnectionManager>;

/// Establish one dedicated `tokio_postgres::Client` with a bounded full-handshake timeout (TCP +
/// TLS + SCRAM, or Unix socket + [`SocketAuthGuard`]), returning `(client, tcp_peer_ip)`.
async fn connect_raw_client(
    config: &PgConnectConfig,
    cached_tls: Option<rustls::ClientConfig>,
) -> Result<(Client, Option<IpAddr>), StoreError> {
    let pg = config.build_tokio_config()?;
    let timeout = config.handshake_timeout();
    let connect_fut = async {
        match &config.endpoint {
            PgEndpoint::Tcp { host, port } => {
                let tls = match cached_tls {
                    Some(cfg) => cfg,
                    None => build_rustls_config(config.ca_file.as_deref())?,
                };
                let (client, peer_ip) = connect_tcp_raw(host, *port, tls, &pg).await?;
                Ok((client, Some(peer_ip)))
            }
            PgEndpoint::Socket { dir, port } => {
                #[cfg(unix)]
                {
                    check_socket_dir_permissions(dir)?;
                    let socket_path = dir.join(format!(".s.PGSQL.{}", port.unwrap_or(5432)));
                    let stream = UnixStream::connect(&socket_path)
                        .await
                        .map_err(|_| StoreError::Unavailable { retryable: true })?;
                    let policy = if config.credentials.password.is_some() {
                        SocketAuthPolicy::ScramOnly
                    } else {
                        SocketAuthPolicy::PeerOnly
                    };
                    let guarded = SocketAuthGuard::new(stream, policy);
                    let (client, connection) = pg
                        .connect_raw(guarded, NoTls)
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    tokio::spawn(async move {
                        if let Err(error) = connection.await {
                            tracing::debug!(%error, "postgresql socket connection closed");
                        }
                    });
                    Ok((client, None))
                }
                #[cfg(not(unix))]
                {
                    let _ = (dir, port);
                    Err(StoreError::Unsupported(
                        "Unix domain sockets are only supported on Unix".to_owned(),
                    ))
                }
            }
        }
    };
    tokio::time::timeout(timeout, connect_fut)
        .await
        .map_err(|_| StoreError::Unavailable { retryable: true })?
}

/// Result of inspecting the runtime role's privileges against section 4.2 / `backends.roles`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoleCheckReport {
    /// Connected PostgreSQL role name (`CURRENT_USER`).
    pub role: String,
    /// `rolsuper` flag on `CURRENT_USER` or any role it can assume via `SET ROLE`.
    pub is_superuser: bool,
    /// `rolbypassrls` flag on `CURRENT_USER` or any role it can assume via `SET ROLE`.
    pub has_bypassrls: bool,
    /// `rolcreaterole` flag on `CURRENT_USER` or any role it can assume via `SET ROLE`.
    pub has_createrole: bool,
    /// `rolcreatedb` flag on `CURRENT_USER` or any role it can assume via `SET ROLE`.
    pub has_createdb: bool,
    /// Qualified names of Umbel tables (`umbel_meta.*`, `us_*.*`) owned by `CURRENT_USER` or any
    /// role it inherits or can assume.
    pub owned_umbel_tables: Vec<String>,
    /// Umbel schemas (`umbel_meta`, `us_*`) where `CURRENT_USER` or any role it inherits or can
    /// assume holds `CREATE` or ownership.
    pub creatable_umbel_schemas: Vec<String>,
}

impl RoleCheckReport {
    /// Whether the runtime role passes every requirement of section 4.2 and `backends.roles`.
    #[must_use]
    pub fn is_ok(&self) -> bool {
        self.violations().is_empty()
    }

    /// Human-readable descriptions of every privilege violation found.
    #[must_use]
    pub fn violations(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.is_superuser {
            out.push(format!("runtime role `{}` is a superuser", self.role));
        }
        if self.has_bypassrls {
            out.push(format!("runtime role `{}` has BYPASSRLS", self.role));
        }
        if self.has_createrole {
            out.push(format!("runtime role `{}` has CREATEROLE", self.role));
        }
        if self.has_createdb {
            out.push(format!("runtime role `{}` has CREATEDB", self.role));
        }
        for table in &self.owned_umbel_tables {
            out.push(format!(
                "runtime role `{}` owns Umbel table `{table}`",
                self.role
            ));
        }
        for schema in &self.creatable_umbel_schemas {
            out.push(format!(
                "runtime role `{}` may CREATE in or owns Umbel schema `{schema}`",
                self.role
            ));
        }
        out
    }
}

/// Bounded connection pool for the **runtime** PostgreSQL role (section 4.2).
/// Refuses [`PgRole::Admin`] configs; least-privilege enforcement is checked by [`Self::check_runtime_role`].
#[derive(Clone)]
pub struct PgPool {
    pool: ManagedPgPool,
    config: PgConnectConfig,
    runtime: Arc<PgRuntime>,
}

impl fmt::Debug for PgPool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgPool")
            .field("database", &self.config.database)
            .field("user", &self.config.credentials.user)
            .field("pool_size", &self.config.pool_size)
            .finish_non_exhaustive()
    }
}

impl PgPool {
    /// Open a bounded runtime pool and verify connectivity on one initial connection.
    ///
    /// # Errors
    /// - [`StoreError::Invalid`] if `config` is not a [`PgRole::Runtime`] config, is invalid, or
    ///   this function is called from an async worker thread without `in_blocking`.
    /// - [`StoreError::Unavailable`] if TLS verification, SCRAM channel binding, socket auth
    ///   policy, handshake timeout, or connection fails.
    /// - [`StoreError::Busy`] if waiting on the pool times out.
    pub fn connect_runtime(config: PgConnectConfig) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let runtime = Arc::new(PgRuntime::new()?);
        Self::connect_runtime_with(config, runtime)
    }

    /// Open a bounded runtime pool sharing an existing [`PgRuntime`].
    ///
    /// # Errors
    /// Same as [`Self::connect_runtime`].
    pub fn connect_runtime_with(
        config: PgConnectConfig,
        runtime: Arc<PgRuntime>,
    ) -> Result<Self, StoreError> {
        Self::connect_runtime_inner(config, runtime, None)
    }

    /// Build a fresh bounded runtime pool sharing this pool's configuration and [`PgRuntime`]
    /// whose connection factory runs `check` on EVERY newly created or reconnected physical
    /// PostgreSQL connection before its first use, and verify connectivity on one initial
    /// connection immediately (Astra #1).
    ///
    /// # Errors
    /// Same as [`Self::connect_runtime`], plus any [`StoreError`] returned by `check` on the
    /// initial physical connection.
    pub fn with_authority_check(
        &self,
        check: ConnectionAuthorityCheck,
    ) -> Result<Self, StoreError> {
        Self::connect_runtime_inner(self.config.clone(), Arc::clone(&self.runtime), Some(check))
    }

    fn connect_runtime_inner(
        config: PgConnectConfig,
        runtime: Arc<PgRuntime>,
        authority_check: Option<ConnectionAuthorityCheck>,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if config.role != PgRole::Runtime {
            return Err(StoreError::invalid(
                "PgPool requires a Runtime role configuration; use PgAdminConnection for Admin",
            ));
        }
        // Validate config & TLS/socket settings eagerly before building the pool.
        let _ = config.build_tokio_config()?;
        let rustls_cfg = match &config.endpoint {
            PgEndpoint::Tcp { .. } => Some(build_rustls_config(config.ca_file.as_deref())?),
            PgEndpoint::Socket { dir, .. } => {
                #[cfg(unix)]
                {
                    check_socket_dir_permissions(dir)?;
                    None
                }
                #[cfg(not(unix))]
                {
                    let _ = dir;
                    return Err(StoreError::Unsupported(
                        "Unix domain sockets are only supported on Unix".to_owned(),
                    ));
                }
            }
        };
        let wait = Duration::from_millis(config.lock_timeout_ms);
        let handshake = config.handshake_timeout();
        let manager = PgConnectionManager {
            config: config.clone(),
            rustls_cfg,
            authority_check,
        };
        let pool: ManagedPgPool = ManagedPool::builder(manager)
            .max_size(config.pool_size)
            .runtime(DeadpoolRuntime::Tokio1)
            .wait_timeout(Some(wait))
            .create_timeout(Some(handshake))
            .recycle_timeout(Some(wait))
            .build()
            .map_err(|error| StoreError::Invalid(format!("cannot build postgres pool: {error}")))?;

        let pool_probe = pool.clone();
        runtime.block_on(async move {
            tokio::time::timeout(handshake, async move {
                let client = pool_probe.get().await.map_err(|e| map_pool_error(&e))?;
                client
                    .simple_query("SELECT 1")
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                Ok(())
            })
            .await
            .map_err(|_| StoreError::Unavailable { retryable: true })?
        })?;

        Ok(Self {
            pool,
            config,
            runtime,
        })
    }

    /// Close this pool so no cached or new physical connections can be checked out (called when a
    /// shared host's serving lease heartbeat detects authority loss or rebind).
    pub fn close(&self) {
        self.pool.close();
    }

    /// Evict all currently idle connections from this pool, forcing the next checkout to establish
    /// a fresh physical connection through the connection factory.
    pub fn evict_idle(&self) {
        self.pool.retain(|_, _| false);
    }

    /// Shared handle to this pool's dedicated blocking runtime.
    #[must_use]
    pub fn runtime(&self) -> &Arc<PgRuntime> {
        &self.runtime
    }

    /// Access the underlying managed pool for internal async queries.
    #[must_use]
    pub fn inner(&self) -> &ManagedPgPool {
        &self.pool
    }

    /// Validated connection configuration.
    #[must_use]
    pub fn config(&self) -> &PgConnectConfig {
        &self.config
    }

    /// Check out one pooled connection and run `SELECT 1`, exercising the pool wait and backend
    /// error mappings (`Busy` on wait timeout, `Unavailable` on lost connection).
    ///
    /// # Errors
    /// [`StoreError::Busy`], [`StoreError::Unavailable`], [`StoreError::Invalid`].
    pub fn ping(&self) -> Result<(), StoreError> {
        let pool = self.pool.clone();
        self.runtime.block_on(async move {
            let client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            client
                .simple_query("SELECT 1")
                .await
                .map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    /// Open a dedicated runtime connection **outside** the pool, for session-level advisory locks
    /// (rotation leases, `INDEX_WRITER_LOCK`, and `backends.pooling`; sections 4.2, 4.7, 4.8).
    ///
    /// # Errors
    /// [`StoreError::Invalid`], [`StoreError::Unavailable`].
    pub fn connect_dedicated(&self) -> Result<PgDedicatedConnection, StoreError> {
        let cfg = self.config.clone();
        let (client, peer_ip) = self
            .runtime
            .block_on(async move { connect_raw_client(&cfg, None).await })?;
        Ok(PgDedicatedConnection {
            client: Arc::new(tokio::sync::Mutex::new(client)),
            runtime: Arc::clone(&self.runtime),
            peer_ip,
        })
    }

    /// Probe the connected server's product, major version, full version and `system_identifier`
    /// under the runtime role (sections 4.1 and 4.7).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`], [`StoreError::Busy`], [`StoreError::Invalid`] (for example if
    /// `pg_control_system()` was revoked).
    pub fn probe_server_info(&self) -> Result<ServerInfo, StoreError> {
        let pool = self.pool.clone();
        self.runtime.block_on(async move {
            let client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            probe_server_info_async(&client).await
        })
    }

    /// Probe the connected server's cluster `system_identifier` and `current_database()` under the
    /// runtime role (used to bind each assigned backend alias to its verified cluster and database
    /// identity in shared-deployment peer compatibility checks; section 5.6).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`], [`StoreError::Busy`], [`StoreError::Invalid`].
    pub fn probe_database_identity(&self) -> Result<(String, String), StoreError> {
        let pool = self.pool.clone();
        self.runtime.block_on(async move {
            let client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let row = client
                .query_one(
                    "SELECT system_identifier::text, pg_catalog.current_database()::text \
                     FROM pg_catalog.pg_control_system()",
                    &[],
                )
                .await
                .map_err(|error| {
                    if let Some(db) = error.as_db_error()
                        && *db.code() == tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE
                    {
                        return StoreError::Invalid(
                            "runtime role cannot call pg_catalog.pg_control_system(); restore GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC (or the runtime role)".to_owned(),
                        );
                    }
                    map_pg_error(&error)
                })?;
            let sys_id: String = row.get(0);
            let db_name: String = row.get(1);
            if sys_id.trim().is_empty() || db_name.trim().is_empty() {
                return Err(StoreError::Invalid(
                    "PostgreSQL returned an empty system_identifier or current_database()"
                        .to_owned(),
                ));
            }
            Ok((sys_id, db_name))
        })
    }

    /// Canonical endpoint key for this pool's configured target PostgreSQL endpoint (without a
    /// live socket peer IP; authority checks always pass a connection's own `peer_ip`).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] or [`StoreError::Invalid`] if identity cannot be resolved.
    pub fn canonical_endpoint(&self) -> Result<String, StoreError> {
        self.canonical_endpoint_for_peer_ip(None)
    }

    pub(crate) fn canonical_endpoint_for_peer_ip(
        &self,
        peer_ip: Option<IpAddr>,
    ) -> Result<String, StoreError> {
        self.config.canonical_endpoint_for_peer_ip(peer_ip)
    }

    /// Inspect the runtime role's privileges against section 4.2 / `backends.roles`.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`], [`StoreError::Busy`], [`StoreError::Io`].
    pub fn check_runtime_role(&self) -> Result<RoleCheckReport, StoreError> {
        let pool = self.pool.clone();
        self.runtime.block_on(async move {
            let client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            check_runtime_role_async(&client).await
        })
    }

    /// Run the `backends.pooling` probe (section 4.2 and 7.2): sets a random session value and a
    /// session-level advisory lock in one transaction on a dedicated connection, verifies both
    /// survive into a second transaction on that connection and block a second connection, then
    /// cleans up. Fails closed behind a transaction-pooling proxy.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if the session value or advisory lock did not survive;
    /// [`StoreError::Unavailable`] / [`StoreError::Busy`] on connection failures.
    pub fn check_pooling(&self) -> Result<(), StoreError> {
        let cfg = self.config.clone();
        self.runtime.block_on(async move {
            let (dedicated, _) = connect_raw_client(&cfg, None).await?;
            let (observer, _) = connect_raw_client(&cfg, None).await?;
            check_pooling_roundtrip(&dedicated, &dedicated, &observer).await
        })
    }
}

/// Dedicated runtime connection outside the pool (sections 4.2, 4.7, 4.8).
pub struct PgDedicatedConnection {
    client: Arc<tokio::sync::Mutex<Client>>,
    runtime: Arc<PgRuntime>,
    peer_ip: Option<IpAddr>,
}

impl fmt::Debug for PgDedicatedConnection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgDedicatedConnection")
            .finish_non_exhaustive()
    }
}

impl PgDedicatedConnection {
    /// Actual peer IP observed on this dedicated connection's TCP socket (`None` for Unix sockets).
    #[must_use]
    pub fn peer_ip(&self) -> Option<IpAddr> {
        self.peer_ip
    }

    pub(crate) fn client(&self) -> &Arc<tokio::sync::Mutex<Client>> {
        &self.client
    }

    /// Run a closure with exclusive access to this dedicated connection's `tokio_postgres::Client`.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if called from an async worker thread without `in_blocking`, or
    /// any error returned by `f`.
    pub fn with_client<F, Fut, T>(&self, f: F) -> Result<T, StoreError>
    where
        F: FnOnce(Arc<tokio::sync::Mutex<Client>>) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = Result<T, StoreError>> + Send + 'static,
        T: Send + 'static,
    {
        let client = Arc::clone(&self.client);
        self.runtime.block_on(async move { f(client).await })
    }
}

/// Dedicated **admin**-role connection used only by schema-changing CLI commands (`store-init`,
/// `store-move` provisioning, `store-certify` scratch schema; sections 4.2 and 4.10).
///
/// Never created from a [`PgRole::Runtime`] configuration.
pub struct PgAdminConnection {
    client: Arc<tokio::sync::Mutex<Client>>,
    config: PgConnectConfig,
    runtime: Arc<PgRuntime>,
}

impl fmt::Debug for PgAdminConnection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgAdminConnection")
            .field("database", &self.config.database)
            .field("user", &self.config.credentials.user)
            .finish_non_exhaustive()
    }
}

impl PgAdminConnection {
    /// Open a dedicated admin-role connection.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `config` is not [`PgRole::Admin`], is invalid, or called from
    /// an async worker thread without `in_blocking`; [`StoreError::Unavailable`] on TLS, SCRAM
    /// channel-binding, handshake timeout, or network failure.
    pub fn connect(config: PgConnectConfig) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let runtime = Arc::new(PgRuntime::new()?);
        Self::connect_with(config, runtime)
    }

    /// Open a dedicated admin-role connection sharing an existing [`PgRuntime`].
    ///
    /// # Errors
    /// Same as [`Self::connect`].
    pub fn connect_with(
        config: PgConnectConfig,
        runtime: Arc<PgRuntime>,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if config.role != PgRole::Admin {
            return Err(StoreError::invalid(
                "PgAdminConnection requires an Admin role configuration",
            ));
        }
        let cfg_clone = config.clone();
        let (client, _) =
            runtime.block_on(async move { connect_raw_client(&cfg_clone, None).await })?;
        Ok(Self {
            client: Arc::new(tokio::sync::Mutex::new(client)),
            config,
            runtime,
        })
    }

    /// Admin role name.
    #[must_use]
    pub fn user(&self) -> &str {
        self.config.user()
    }

    /// Shared handle to the blocking runtime.
    #[must_use]
    pub fn runtime(&self) -> &Arc<PgRuntime> {
        &self.runtime
    }

    /// Internal mutex-guarded client for schema migrations.
    pub(crate) fn client(&self) -> &Arc<tokio::sync::Mutex<Client>> {
        &self.client
    }
}

/// Core `backends.pooling` check between transaction 1 (`tx1_client`), transaction 2 (`tx2_client`)
/// and an independent `observer` connection.
///
/// In real usage `tx1_client` and `tx2_client` are the same dedicated connection; passing two
/// distinct connections simulates a transaction-pooling proxy (such as PgBouncer in transaction
/// mode) and fails closed.
///
/// # Errors
/// [`StoreError::Invalid`] if the session setting or advisory lock did not survive across
/// transactions or was not visible as held against `observer`.
pub async fn check_pooling_roundtrip(
    tx1_client: &Client,
    tx2_client: &Client,
    observer: &Client,
) -> Result<(), StoreError> {
    let mut rand_bytes = [0u8; 20];
    getrandom::fill(&mut rand_bytes)
        .map_err(|error| StoreError::Io(format!("OS randomness failed: {error}")))?;
    let mut token = String::with_capacity(32);
    for b in &rand_bytes[..16] {
        use fmt::Write as _;
        let _ = write!(&mut token, "{b:02x}");
    }
    let obj_id = i32::from_be_bytes([
        rand_bytes[16],
        rand_bytes[17],
        rand_bytes[18],
        rand_bytes[19],
    ]);

    // Transaction 1: set session-level GUC (`is_local = false`) and take session advisory lock.
    tx1_client
        .batch_execute("BEGIN")
        .await
        .map_err(|e| map_pg_error(&e))?;
    let tx1_res: Result<bool, StoreError> = async {
        tx1_client
            .query_one(
                "SELECT pg_catalog.set_config('umbel.pool_probe', $1, false), \
                        pg_catalog.pg_try_advisory_lock($2, $3)",
                &[&token, &POOLING_PROBE_CLASS_ID, &obj_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))
            .map(|row| row.get::<_, bool>(1))
    }
    .await;
    match tx1_res {
        Ok(true) => {
            tx1_client
                .batch_execute("COMMIT")
                .await
                .map_err(|e| map_pg_error(&e))?;
        }
        Ok(false) => {
            let _ = tx1_client.batch_execute("ROLLBACK").await;
            return Err(StoreError::Invalid(
                "backends.pooling: could not acquire probe session advisory lock".to_owned(),
            ));
        }
        Err(err) => {
            let _ = tx1_client.batch_execute("ROLLBACK").await;
            return Err(err);
        }
    }

    // Transaction 2: verify both the session GUC and the session advisory lock survived,
    // and that a second connection cannot acquire the same lock.
    let verify_res: Result<(), StoreError> = async {
        tx2_client
            .batch_execute("BEGIN READ ONLY")
            .await
            .map_err(|e| map_pg_error(&e))?;
        let class_i64 = i64::from(POOLING_PROBE_CLASS_ID);
        let obj_i64 = i64::from(obj_id);
        let row = tx2_client
            .query_one(
                "SELECT pg_catalog.current_setting('umbel.pool_probe', true), \
                        EXISTS ( \
                            SELECT 1 FROM pg_catalog.pg_locks \
                            WHERE locktype OPERATOR(pg_catalog.=) 'advisory' \
                              AND pid OPERATOR(pg_catalog.=) pg_catalog.pg_backend_pid() \
                              AND classid OPERATOR(pg_catalog.=) ($1::int8 OPERATOR(pg_catalog.&) 4294967295)::oid \
                              AND objid OPERATOR(pg_catalog.=) ($2::int8 OPERATOR(pg_catalog.&) 4294967295)::oid \
                              AND objsubid OPERATOR(pg_catalog.=) 2 \
                              AND granted \
                        )",
                &[&class_i64, &obj_i64],
            )
            .await;
        let row = match row {
            Ok(r) => {
                let _ = tx2_client.batch_execute("COMMIT").await;
                r
            }
            Err(e) => {
                let _ = tx2_client.batch_execute("ROLLBACK").await;
                return Err(map_pg_error(&e));
            }
        };
        let observed_token: Option<String> = row.get(0);
        let lock_held: bool = row.get(1);
        if observed_token.as_deref() != Some(token.as_str()) {
            return Err(StoreError::Invalid(
                "backends.pooling: session setting did not survive between transactions (transaction-pooling proxy detected)".to_owned(),
            ));
        }
        if !lock_held {
            return Err(StoreError::Invalid(
                "backends.pooling: session advisory lock did not survive between transactions (transaction-pooling proxy detected)".to_owned(),
            ));
        }
        let observer_acquired: bool = observer
            .query_one(
                "SELECT pg_catalog.pg_try_advisory_lock($1, $2)",
                &[&POOLING_PROBE_CLASS_ID, &obj_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if observer_acquired {
            let _ = observer
                .query_one(
                    "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                    &[&POOLING_PROBE_CLASS_ID, &obj_id],
                )
                .await;
            return Err(StoreError::Invalid(
                "backends.pooling: second connection acquired the probe advisory lock (session lock not held)".to_owned(),
            ));
        }
        Ok(())
    }
    .await;

    // Best-effort cleanup on tx1_client regardless of verification outcome.
    let _ = tx1_client
        .query_one(
            "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
            &[&POOLING_PROBE_CLASS_ID, &obj_id],
        )
        .await;
    let _ = tx1_client.batch_execute("RESET umbel.pool_probe").await;

    verify_res
}

async fn probe_server_info_async(client: &Client) -> Result<ServerInfo, StoreError> {
    let row = client
        .query_typed_one(
            "SELECT pg_catalog.version(), \
                    pg_catalog.current_setting('server_version_num'), \
                    pg_catalog.current_setting('server_version')",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let full_banner: String = row.get(0);
    let version_num_str: String = row.get(1);
    let server_version: String = row.get(2);

    let product = full_banner
        .split_whitespace()
        .next()
        .unwrap_or("PostgreSQL")
        .to_owned();
    let version_num: u32 = version_num_str.parse().map_err(|_| {
        StoreError::Io(format!(
            "cannot parse PostgreSQL server_version_num `{version_num_str}`"
        ))
    })?;
    let major = version_num / 10_000;
    let short_version = server_version
        .split_whitespace()
        .next()
        .unwrap_or(&server_version)
        .to_owned();

    let sys_id_row = client
        .query_typed_one(
            "SELECT system_identifier::text FROM pg_catalog.pg_control_system()",
            &[],
        )
        .await
        .map_err(|error| {
            if let Some(db) = error.as_db_error()
                && *db.code() == tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE
            {
                return StoreError::Invalid(
                    "runtime role cannot call pg_catalog.pg_control_system(); restore GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC (or the runtime role)".to_owned(),
                );
            }
            map_pg_error(&error)
        })?;
    let system_identifier: String = sys_id_row.get(0);

    Ok(ServerInfo {
        product,
        major,
        version: short_version,
        system_identifier,
    })
}

async fn check_runtime_role_async(client: &Client) -> Result<RoleCheckReport, StoreError> {
    // Role attributes (`rolsuper`, `rolbypassrls`, `rolcreaterole`, `rolcreatedb`) are never
    // inherited via `USAGE`, only held directly or activated via `SET ROLE` (`'SET'`). Checking
    // `SET` (rather than `MEMBER`) avoids false positives on PG 16+ `INHERIT FALSE, SET FALSE`
    // memberships while catching every role the login can assume.
    let row = client
        .query_one(
            "SELECT CURRENT_USER::text, \
                    COALESCE(pg_catalog.bool_or(r.rolsuper), false), \
                    COALESCE(pg_catalog.bool_or(r.rolbypassrls), false), \
                    COALESCE(pg_catalog.bool_or(r.rolcreaterole), false), \
                    COALESCE(pg_catalog.bool_or(r.rolcreatedb), false) \
             FROM pg_catalog.pg_roles r \
             WHERE r.rolname OPERATOR(pg_catalog.=) CURRENT_USER \
                OR pg_catalog.pg_has_role(CURRENT_USER, r.oid, 'SET')",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let role: String = row.get(0);
    let is_superuser: bool = row.get(1);
    let has_bypassrls: bool = row.get(2);
    let has_createrole: bool = row.get(3);
    let has_createdb: bool = row.get(4);

    // Table ownership: check every identity `u` the login can assume (`CURRENT_USER` or via
    // `SET ROLE`), including ownership inherited (`USAGE`) by any such assumable identity.
    // Scope to exact Umbel schema names (`umbel_meta` or `^us_[a-z2-7]{26}$`).
    let owned_rows = client
        .query(
            "SELECT n.nspname::text OPERATOR(pg_catalog.||) '.' OPERATOR(pg_catalog.||) c.relname::text \
             FROM pg_catalog.pg_class c \
             JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
             WHERE c.relkind IN ('r', 'p') \
               AND ( \
                   n.nspname OPERATOR(pg_catalog.=) 'umbel_meta' \
                   OR n.nspname OPERATOR(pg_catalog.~) '^us_[a-z2-7]{26}$' \
               ) \
               AND EXISTS ( \
                   SELECT 1 FROM pg_catalog.pg_roles u \
                   WHERE ( \
                       u.rolname OPERATOR(pg_catalog.=) CURRENT_USER \
                       OR pg_catalog.pg_has_role(CURRENT_USER, u.oid, 'SET') \
                   ) \
                   AND ( \
                       u.oid OPERATOR(pg_catalog.=) c.relowner \
                       OR pg_catalog.pg_has_role(u.oid, c.relowner, 'USAGE') \
                   ) \
               ) \
             ORDER BY (n.nspname::text OPERATOR(pg_catalog.||) '.' OPERATOR(pg_catalog.||) c.relname::text) COLLATE \"C\"",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let owned_umbel_tables = owned_rows
        .into_iter()
        .map(|r| r.get::<_, String>(0))
        .collect();

    // Schema CREATE authority: check every identity `u` the login can assume (`CURRENT_USER` or
    // via `SET ROLE`). `has_schema_privilege(u.oid, n.oid, 'CREATE')` already resolves `u`'s own
    // and inherited (`USAGE`) `CREATE` grants without attributing an inherit-only (`SET FALSE`)
    // superuser's implicit privileges to `u`.
    let schema_rows = client
        .query(
            "SELECT n.nspname::text \
             FROM pg_catalog.pg_namespace n \
             WHERE ( \
                 n.nspname OPERATOR(pg_catalog.=) 'umbel_meta' \
                 OR n.nspname OPERATOR(pg_catalog.~) '^us_[a-z2-7]{26}$' \
             ) \
               AND EXISTS ( \
                   SELECT 1 FROM pg_catalog.pg_roles u \
                   WHERE ( \
                       u.rolname OPERATOR(pg_catalog.=) CURRENT_USER \
                       OR pg_catalog.pg_has_role(CURRENT_USER, u.oid, 'SET') \
                   ) \
                   AND ( \
                       pg_catalog.has_schema_privilege(u.oid, n.oid, 'CREATE') \
                       OR u.oid OPERATOR(pg_catalog.=) n.nspowner \
                       OR pg_catalog.pg_has_role(u.oid, n.nspowner, 'USAGE') \
                   ) \
               ) \
             ORDER BY n.nspname::text COLLATE \"C\"",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let creatable_umbel_schemas = schema_rows
        .into_iter()
        .map(|r| r.get::<_, String>(0))
        .collect();

    Ok(RoleCheckReport {
        role,
        is_superuser,
        has_bypassrls,
        has_createrole,
        has_createdb,
        owned_umbel_tables,
        creatable_umbel_schemas,
    })
}

/// Check whether `info` is a supported PostgreSQL major (16, 17, 18 or 19) whose upstream
/// end-of-life date has not passed by `today_utc` (`(year, month, day)` in UTC; section 4.1,
/// D135 amended by step 3).
///
/// # Errors
/// [`StoreError::Invalid`] if the major version is below 16, not in the supported table, or past
/// its compiled-in EOL date.
pub fn check_server_support(info: &ServerInfo, today_utc: (i32, u8, u8)) -> Result<(), StoreError> {
    if info.major < MIN_SUPPORTED_MAJOR {
        return Err(StoreError::Invalid(format!(
            "unsupported PostgreSQL major version {}; minimum supported major is {MIN_SUPPORTED_MAJOR}",
            info.major
        )));
    }
    let Some((_, eol)) = POSTGRES_EOL_TABLE
        .iter()
        .find(|(major, _)| *major == info.major)
    else {
        return Err(StoreError::Invalid(format!(
            "unsupported PostgreSQL major version {}; supported majors are {:?}",
            info.major, SUPPORTED_MAJORS
        )));
    };
    if today_utc > *eol {
        return Err(StoreError::Invalid(format!(
            "PostgreSQL major version {} reached upstream end of life on {:04}-{:02}-{:02}",
            info.major, eol.0, eol.1, eol.2
        )));
    }
    Ok(())
}

/// Current UTC calendar date `(year, month, day)` from the host's clock, for
/// [`check_server_support`].
#[must_use]
pub fn today_utc() -> (i32, u8, u8) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    days_to_ymd((secs / 86_400) as i64)
}

/// Howard Hinnant's civil-from-days algorithm (UTC days since 1970-01-01 -> `(Y, M, D)`).
fn days_to_ymd(days: i64) -> (i32, u8, u8) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year as i32, m as u8, d as u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_date_conversion_matches_known_dates() {
        assert_eq!(days_to_ymd(0), (1970, 1, 1));
        // 2026-11-30 is 20787 days since 1970-01-01.
        assert_eq!(days_to_ymd(20_787), (2026, 11, 30));
    }

    #[test]
    fn server_support_checks_supported_majors_and_eol_dates() {
        let make = |major| ServerInfo {
            product: "PostgreSQL".to_owned(),
            major,
            version: format!("{major}.0"),
            system_identifier: "1234567890".to_owned(),
        };
        assert!(check_server_support(&make(15), (2026, 11, 30)).is_err());
        assert!(check_server_support(&make(16), (2026, 11, 30)).is_ok());
        assert!(check_server_support(&make(16), (2028, 11, 9)).is_ok());
        assert!(check_server_support(&make(16), (2028, 11, 10)).is_err());
        assert!(check_server_support(&make(17), (2029, 11, 8)).is_ok());
        assert!(check_server_support(&make(17), (2029, 11, 9)).is_err());
        assert!(check_server_support(&make(18), (2030, 11, 14)).is_ok());
        assert!(check_server_support(&make(18), (2030, 11, 15)).is_err());
        assert!(check_server_support(&make(19), (2031, 11, 19)).is_ok());
        assert!(check_server_support(&make(19), (2031, 11, 20)).is_err());
        // Unlisted future major is refused until certified and added to the table.
        assert!(check_server_support(&make(20), (2026, 11, 30)).is_err());
    }

    fn random_test_pw() -> String {
        let mut buf = [0u8; 8];
        crate::fill_random(&mut buf).expect("rng");
        crate::encode_hex(&buf)
    }

    #[test]
    fn credentials_debug_redacts_password() {
        let secret = random_test_pw();
        let creds = PgRoleCredentials::with_password("umbel_runtime", secret.clone());
        let rendered = format!("{creds:?}");
        assert!(rendered.contains("umbel_runtime"));
        assert!(!rendered.contains(&secret));
    }

    #[test]
    fn tcp_config_requires_password_and_valid_bounds() {
        let tcp = |h: &str| PgEndpoint::Tcp {
            host: h.to_owned(),
            port: 5432,
        };
        let sock = |d: &str| PgEndpoint::Socket {
            dir: PathBuf::from(d),
            port: None,
        };
        let peer = || PgRoleCredentials::peer("umbel_runtime");
        let pw = || PgRoleCredentials::with_password("umbel_runtime", random_test_pw());
        for cfg in [
            PgConnectConfig::runtime(tcp("127.0.0.1"), "umbel", peer()),
            PgConnectConfig::runtime(tcp("/run/postgresql"), "umbel", pw()),
            PgConnectConfig::runtime(sock("relative/socket"), "umbel", peer()),
            PgConnectConfig::runtime(sock("/run/postgresql"), "umbel", peer()).with_pool_size(0),
        ] {
            assert!(cfg.validate().is_err());
        }
    }
}
