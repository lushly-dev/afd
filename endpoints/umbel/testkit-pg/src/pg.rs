//! Throwaway local PostgreSQL cluster lifecycle: binary discovery, `initdb`, TLS and `pg_hba.conf`
//! configuration, role provisioning, `psql` helpers, and deterministic teardown on drop.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use tempfile::TempDir;

use crate::resources::{ClusterGate, SlotPermit, create_cluster_dir, global_cluster_gate};
use crate::{
    Error, TestCa, executable_name, find_on_path, random_hex, set_owner_only_dir, write_file,
};

const ENV_PG_BIN_DIR: &str = "UMBEL_PG_BIN_DIR";
const DEFAULT_DATABASE: &str = "umbel";
const DEFAULT_ADMIN_ROLE: &str = "umbel_admin";
const DEFAULT_RUNTIME_ROLE: &str = "umbel_runtime";
const BOOTSTRAP_SUPERUSER: &str = "postgres";
const STARTUP_ATTEMPTS: usize = 3;
const READY_TIMEOUT: Duration = Duration::from_secs(15);
const READY_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Inherited libpq environment variables cleared before invoking `psql`, so caller environment
/// settings (such as `PGHOSTADDR` or `PGSERVICE`) can never redirect or alter fixture queries.
const LIBPQ_ENV_VARS: &[&str] = &[
    "PGHOST",
    "PGHOSTADDR",
    "PGPORT",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
    "PGPASSFILE",
    "PGSERVICE",
    "PGSERVICEFILE",
    "PGOPTIONS",
    "PGAPPNAME",
    "PGSSLMODE",
    "PGSSLROOTCERT",
    "PGSSLCERT",
    "PGSSLKEY",
    "PGSSLCRL",
    "PGSSLCRLDIR",
    "PGSSLMINPROTOCOLVERSION",
    "PGSSLMAXPROTOCOLVERSION",
    "PGREQUIRESSL",
    "PGCHANNELBINDING",
    "PGREQUIREAUTH",
    "PGCONNECT_TIMEOUT",
    "PGGSSENCMODE",
    "PGTARGETSESSIONATTRS",
];

/// Resolved system PostgreSQL binaries (`initdb`, `postgres`, `psql`, plus optional `pg_ctl` and
/// `pg_dump`). Never downloads a server (D147).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PgBinaries {
    initdb: PathBuf,
    postgres: PathBuf,
    psql: PathBuf,
    pg_ctl: Option<PathBuf>,
    pg_dump: Option<PathBuf>,
    server_version: String,
    server_major: u32,
}

impl PgBinaries {
    /// Discover `initdb`, `postgres` and `psql` from `UMBEL_PG_BIN_DIR` (when set) or `PATH`.
    ///
    /// # Errors
    /// Fails closed (never skips) if any required binary is missing or `postgres --version` cannot
    /// be parsed.
    pub fn discover() -> Result<Self, Error> {
        if let Some(dir) = std::env::var_os(ENV_PG_BIN_DIR)
            && !dir.is_empty()
        {
            return Self::from_dir(Path::new(&dir));
        }
        let initdb = find_on_path("initdb").ok_or_else(|| missing_binary("initdb", None))?;
        let postgres = find_on_path("postgres").ok_or_else(|| missing_binary("postgres", None))?;
        let psql = find_on_path("psql").ok_or_else(|| missing_binary("psql", None))?;
        let pg_ctl = sibling_or_path(&postgres, "pg_ctl");
        let pg_dump = sibling_or_path(&postgres, "pg_dump");
        Self::finalize(initdb, postgres, psql, pg_ctl, pg_dump)
    }

    /// Resolve `initdb`, `postgres` and `psql` from one explicit directory.
    ///
    /// # Errors
    /// Fails closed if any required binary is absent from `dir` or `postgres --version` fails.
    pub fn from_dir(dir: &Path) -> Result<Self, Error> {
        let required = |name: &str| -> Result<PathBuf, Error> {
            let path = dir.join(executable_name(name));
            if path.is_file() {
                Ok(path)
            } else {
                Err(missing_binary(name, Some(dir)))
            }
        };
        let initdb = required("initdb")?;
        let postgres = required("postgres")?;
        let psql = required("psql")?;
        let optional = |name: &str| {
            let path = dir.join(executable_name(name));
            path.is_file().then_some(path)
        };
        Self::finalize(
            initdb,
            postgres,
            psql,
            optional("pg_ctl"),
            optional("pg_dump"),
        )
    }

    fn finalize(
        initdb: PathBuf,
        postgres: PathBuf,
        psql: PathBuf,
        pg_ctl: Option<PathBuf>,
        pg_dump: Option<PathBuf>,
    ) -> Result<Self, Error> {
        let (server_version, server_major) = probe_version(&postgres)?;
        Ok(Self {
            initdb,
            postgres,
            psql,
            pg_ctl,
            pg_dump,
            server_version,
            server_major,
        })
    }

    /// Path to `initdb`.
    pub fn initdb(&self) -> &Path {
        &self.initdb
    }

    /// Path to `postgres`.
    pub fn postgres(&self) -> &Path {
        &self.postgres
    }

    /// Path to `psql`.
    pub fn psql(&self) -> &Path {
        &self.psql
    }

    /// Path to `pg_ctl`, when present beside `postgres` or on `PATH`.
    pub fn pg_ctl(&self) -> Option<&Path> {
        self.pg_ctl.as_deref()
    }

    /// Path to `pg_dump`, when present beside `postgres` or on `PATH`.
    pub fn pg_dump(&self) -> Option<&Path> {
        self.pg_dump.as_deref()
    }

    /// Raw output of `postgres --version`.
    pub fn server_version(&self) -> &str {
        &self.server_version
    }

    /// Parsed major version of `postgres` (for example `16`, `17`, `18`, `19`).
    pub fn server_major(&self) -> u32 {
        self.server_major
    }
}

fn sibling_or_path(postgres: &Path, name: &str) -> Option<PathBuf> {
    if let Some(dir) = postgres.parent() {
        let sibling = dir.join(executable_name(name));
        if sibling.is_file() {
            return Some(sibling);
        }
    }
    find_on_path(name)
}

fn missing_binary(name: &str, dir: Option<&Path>) -> Error {
    match dir {
        Some(dir) => Error::new(format!(
            "missing PostgreSQL binary `{name}` in {} ({ENV_PG_BIN_DIR}); install PostgreSQL 16+ (see SETUP.md)",
            dir.display()
        )),
        None => Error::new(format!(
            "missing PostgreSQL binary `{name}` on PATH (and {ENV_PG_BIN_DIR} is not set); install PostgreSQL 16+ (see SETUP.md)"
        )),
    }
}

fn probe_version(postgres: &Path) -> Result<(String, u32), Error> {
    let output = Command::new(postgres)
        .arg("--version")
        .output()
        .map_err(|error| Error::new(format!("cannot run {}: {error}", postgres.display())))?;
    if !output.status.success() {
        return Err(Error::new(format!(
            "{} --version exited with {}: {}",
            postgres.display(),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    let line = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let major = parse_major_version(&line).ok_or_else(|| {
        Error::new(format!(
            "cannot parse PostgreSQL major version from `{line}`"
        ))
    })?;
    Ok((line, major))
}

fn parse_major_version(version_output: &str) -> Option<u32> {
    // Handles `postgres (PostgreSQL) 18.7 (Homebrew)`, `postgres (PostgreSQL) 16.15 (Ubuntu ...)`,
    // `postgres (PostgreSQL) 19beta1`, `postgres (PostgreSQL) 19.0`.
    let after_parens = version_output
        .split_once(')')
        .map_or(version_output, |(_, rest)| rest)
        .trim();
    let token = after_parens.split_whitespace().next()?;
    let digits: String = token.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse().ok()
}

/// Which server certificate the PostgreSQL cluster presents on TLS handshakes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ServerCertMode {
    /// Server certificate for `127.0.0.1` and `localhost`, signed by the cluster's [`TestCa`].
    #[default]
    Valid,
    /// Server certificate for `wrong-host.invalid`, signed by the cluster's [`TestCa`], so
    /// `verify-full` clients reject the hostname even though they trust the CA.
    WrongHost,
}

/// The `pg_hba.conf` authentication method for `hostssl` TCP connections on `127.0.0.1/32`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TcpAuthMethod {
    /// `scram-sha-256` (the default required by phase 6 section 4.2).
    #[default]
    ScramSha256,
    /// `trust` — for negative tests proving the client refuses non-SCRAM servers.
    Trust,
    /// `password` (cleartext) — for negative tests proving the client refuses cleartext servers.
    Password,
    /// `md5` — for negative tests proving the client refuses MD5 servers.
    Md5,
}

impl TcpAuthMethod {
    fn as_hba(self) -> &'static str {
        match self {
            Self::ScramSha256 => "scram-sha-256",
            Self::Trust => "trust",
            Self::Password => "password",
            Self::Md5 => "md5",
        }
    }
}

/// Configuration options for [`PgCluster::start_with`] and [`PgCluster::start_many_with`].
#[derive(Debug, Clone)]
pub struct PgClusterOptions {
    binaries: Option<PgBinaries>,
    database: String,
    admin_user: String,
    runtime_user: String,
    server_cert_mode: ServerCertMode,
    tcp_auth: TcpAuthMethod,
    allow_plaintext_tcp: bool,
    durable: bool,
    concurrency_exempt: bool,
}

impl Default for PgClusterOptions {
    fn default() -> Self {
        Self {
            binaries: None,
            database: DEFAULT_DATABASE.to_owned(),
            admin_user: DEFAULT_ADMIN_ROLE.to_owned(),
            runtime_user: DEFAULT_RUNTIME_ROLE.to_owned(),
            server_cert_mode: ServerCertMode::Valid,
            tcp_auth: TcpAuthMethod::ScramSha256,
            allow_plaintext_tcp: false,
            durable: false,
            concurrency_exempt: false,
        }
    }
}

impl PgClusterOptions {
    /// Default options: `umbel` database, `umbel_admin` and `umbel_runtime` roles, valid TLS
    /// certificate for `127.0.0.1`/`localhost`, `hostssl` with `scram-sha-256`, `hostnossl`
    /// rejected, non-durable throwaway settings (`initdb --no-sync`, `fsync = off`,
    /// `synchronous_commit = off`, `full_page_writes = off`, `/dev/shm` on Linux when available),
    /// and subject to the per-process concurrent cluster limit.
    pub fn new() -> Self {
        Self::default()
    }

    /// Use explicit PostgreSQL binaries instead of calling [`PgBinaries::discover`].
    pub fn with_binaries(mut self, binaries: PgBinaries) -> Self {
        self.binaries = Some(binaries);
        self
    }

    /// Override the database name (default `umbel`).
    pub fn with_database(mut self, name: impl Into<String>) -> Self {
        self.database = name.into();
        self
    }

    /// Override the admin role name (default `umbel_admin`).
    pub fn with_admin_user(mut self, name: impl Into<String>) -> Self {
        self.admin_user = name.into();
        self
    }

    /// Override the runtime role name (default `umbel_runtime`).
    pub fn with_runtime_user(mut self, name: impl Into<String>) -> Self {
        self.runtime_user = name.into();
        self
    }

    /// Select which server certificate the cluster presents on TLS handshakes.
    pub fn with_server_cert_mode(mut self, mode: ServerCertMode) -> Self {
        self.server_cert_mode = mode;
        self
    }

    /// Select the `hostssl` authentication method (for negative client-auth tests).
    pub fn with_tcp_auth(mut self, method: TcpAuthMethod) -> Self {
        self.tcp_auth = method;
        self
    }

    /// Allow non-TLS TCP connections (`hostnossl`) instead of rejecting them (default `false`).
    pub fn with_allow_plaintext_tcp(mut self, allow: bool) -> Self {
        self.allow_plaintext_tcp = allow;
        self
    }

    /// Keep PostgreSQL's default durability settings (`fsync = on`, `synchronous_commit = on`,
    /// `full_page_writes = on`), run `initdb` without `--no-sync`, and keep the cluster folder in
    /// the normal temporary directory rather than `/dev/shm` (unless `UMBEL_PG_TMPDIR` is set).
    ///
    /// Use this for tests that measure throughput/latency or assert PostgreSQL durability
    /// defaults.
    pub fn with_durable(mut self, durable: bool) -> Self {
        self.durable = durable;
        self
    }

    /// Skip waiting on the per-process concurrent cluster limit while still counting toward active
    /// clusters until dropped.
    ///
    /// Prefer [`PgCluster::start_many`] or [`PgCluster::start_many_with`] when a test starts
    /// several clusters together; use this only when a test already holds clusters and must start
    /// an extra cluster later so two tests cannot deadlock waiting on each other.
    pub fn with_concurrency_exempt(mut self, exempt: bool) -> Self {
        self.concurrency_exempt = exempt;
        self
    }
}

/// Credentials and secret-file path for one PostgreSQL role on a [`PgCluster`].
#[derive(Clone)]
pub struct PgRole {
    user: String,
    password: String,
    password_file: PathBuf,
}

impl fmt::Debug for PgRole {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgRole")
            .field("user", &self.user)
            .field("password_file", &self.password_file)
            .finish_non_exhaustive()
    }
}

impl PgRole {
    /// PostgreSQL role name.
    pub fn user(&self) -> &str {
        &self.user
    }

    /// Generated SCRAM-SHA-256 password for this role.
    pub fn password(&self) -> &str {
        &self.password
    }

    /// Owner-only file (`0600` on Unix) containing the password, ready for `password_file` /
    /// `admin_password_file` in `umbel.toml`.
    pub fn password_file(&self) -> &Path {
        &self.password_file
    }
}

/// TLS files generated for a [`PgCluster`], including the wrong-host fixture certificate and an
/// unrelated CA certificate for negative TLS tests.
#[derive(Debug, Clone)]
pub struct PgTls {
    ca_file: PathBuf,
    server_cert_file: PathBuf,
    server_key_file: PathBuf,
    wrong_host_cert_file: PathBuf,
    wrong_host_key_file: PathBuf,
    untrusted_ca_file: PathBuf,
}

impl PgTls {
    /// Path to the cluster's test CA PEM (`ca_file` in `umbel.toml`, `PGSSLROOTCERT` for `psql`).
    pub fn ca_file(&self) -> &Path {
        &self.ca_file
    }

    /// Path to the valid server certificate PEM (`127.0.0.1` and `localhost`).
    pub fn server_cert_file(&self) -> &Path {
        &self.server_cert_file
    }

    /// Path to the valid server private key PEM (`0600`).
    pub fn server_key_file(&self) -> &Path {
        &self.server_key_file
    }

    /// Path to the wrong-host certificate PEM (`wrong-host.invalid`, signed by the same CA).
    pub fn wrong_host_cert_file(&self) -> &Path {
        &self.wrong_host_cert_file
    }

    /// Path to the wrong-host private key PEM (`0600`).
    pub fn wrong_host_key_file(&self) -> &Path {
        &self.wrong_host_key_file
    }

    /// Path to a second, unrelated test CA PEM that did not sign the server certificate.
    pub fn untrusted_ca_file(&self) -> &Path {
        &self.untrusted_ca_file
    }
}

/// A running throwaway local PostgreSQL cluster. Dropping it stops and reaps the `postgres`
/// process, removes its temporary directory, and releases its concurrency slot.
pub struct PgCluster {
    binaries: PgBinaries,
    port: u16,
    database: String,
    runtime: PgRole,
    admin: PgRole,
    superuser: PgRole,
    tls: PgTls,
    data_dir: PathBuf,
    socket_dir: PathBuf,
    log_file: PathBuf,
    child: Option<Child>,
    // Field drop order runs after `Drop::drop` stops and reaps `child`:
    // 1. `_dir` removes the temporary directory (freeing disk / `/dev/shm`),
    // 2. `_slot` releases the per-process concurrency permit so the next waiter starts only after
    //    both the postmaster and its data directory are gone.
    _dir: TempDir,
    _slot: SlotPermit,
}

impl fmt::Debug for PgCluster {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgCluster")
            .field("host", &"127.0.0.1")
            .field("port", &self.port)
            .field("database", &self.database)
            .field("server_major", &self.binaries.server_major)
            .finish_non_exhaustive()
    }
}

impl PgCluster {
    /// Start a throwaway cluster with [`PgClusterOptions::default`].
    ///
    /// # Errors
    /// Fails closed if required PostgreSQL binaries are missing or cluster startup fails.
    pub fn start() -> Result<Self, Error> {
        Self::start_with(PgClusterOptions::default())
    }

    /// Start a throwaway cluster with explicit `options`.
    ///
    /// # Errors
    /// Fails closed if identifiers are invalid, binaries are missing, or cluster initialisation or
    /// startup fails.
    pub fn start_with(options: PgClusterOptions) -> Result<Self, Error> {
        let [cluster] = Self::start_many_with([options])?;
        Ok(cluster)
    }

    /// Start `N` throwaway clusters with [`PgClusterOptions::default`], acquiring all `N`
    /// concurrency slots in one call so concurrent multi-cluster tests cannot deadlock waiting on
    /// one another.
    ///
    /// # Errors
    /// Fails closed if required PostgreSQL binaries are missing or any cluster fails to start.
    /// Already-started clusters and all acquired slots are cleaned up on error.
    pub fn start_many<const N: usize>() -> Result<[Self; N], Error> {
        Self::start_many_with(std::array::from_fn(|_| PgClusterOptions::default()))
    }

    /// Start `N` throwaway clusters with explicit `options`, acquiring all non-exempt concurrency
    /// slots in one call so concurrent multi-cluster tests cannot deadlock waiting on one another.
    ///
    /// # Errors
    /// Fails closed if any option is invalid, binaries are missing, or any cluster fails to start.
    /// Already-started clusters and all acquired slots are cleaned up on error.
    pub fn start_many_with<const N: usize>(
        options: [PgClusterOptions; N],
    ) -> Result<[Self; N], Error> {
        let gate = global_cluster_gate()?;
        Self::start_many_with_gate(options, gate, create_cluster_dir)
    }

    fn start_many_with_gate<const N: usize>(
        options: [PgClusterOptions; N],
        gate: &Arc<ClusterGate>,
        make_dir: impl Fn(bool) -> Result<TempDir, Error>,
    ) -> Result<[Self; N], Error> {
        for opt in &options {
            validate_options(opt)?;
        }

        let non_exempt = options.iter().filter(|o| !o.concurrency_exempt).count();
        let exempt = N - non_exempt;
        let mut non_exempt_permits = ClusterGate::acquire(gate, non_exempt);
        let mut exempt_permits = ClusterGate::acquire_exempt(gate, exempt);

        let mut clusters = Vec::with_capacity(N);
        for opt in options {
            let permit = if opt.concurrency_exempt {
                exempt_permits.pop()
            } else {
                non_exempt_permits.pop()
            }
            .ok_or_else(|| Error::new("internal concurrency permit count mismatch"))?;
            let dir = make_dir(opt.durable)?;
            clusters.push(Self::start_with_prepared(opt, permit, dir)?);
        }

        clusters
            .try_into()
            .map_err(|_| Error::new("internal cluster count mismatch"))
    }

    // `slot` is declared before `dir` so early `?` returns drop `dir` first and release `slot`
    // only after the temporary directory is removed, matching `PgCluster`'s field drop order.
    fn start_with_prepared(
        options: PgClusterOptions,
        slot: SlotPermit,
        dir: TempDir,
    ) -> Result<Self, Error> {
        let binaries = match options.binaries {
            Some(bins) => bins,
            None => PgBinaries::discover()?,
        };

        set_owner_only_dir(dir.path())?;

        let data_dir = dir.path().join("d");
        let socket_dir = dir.path().join("s");
        let tls_dir = dir.path().join("tls");
        let secrets_dir = dir.path().join("sec");
        for sub in [&socket_dir, &tls_dir, &secrets_dir] {
            fs::create_dir(sub)
                .map_err(|error| Error::new(format!("cannot create {}: {error}", sub.display())))?;
            set_owner_only_dir(sub)?;
        }

        let ca = TestCa::new()?;
        let server_cert = ca.server_certificate(&["127.0.0.1", "localhost"])?;
        let wrong_host_cert = ca.wrong_host_certificate()?;
        let untrusted_ca = TestCa::new()?;

        let tls = PgTls {
            ca_file: tls_dir.join("ca.crt"),
            server_cert_file: tls_dir.join("server.crt"),
            server_key_file: tls_dir.join("server.key"),
            wrong_host_cert_file: tls_dir.join("wrong-host.crt"),
            wrong_host_key_file: tls_dir.join("wrong-host.key"),
            untrusted_ca_file: tls_dir.join("untrusted-ca.crt"),
        };
        write_file(&tls.ca_file, ca.certificate_pem().as_bytes(), false)?;
        write_file(
            &tls.server_cert_file,
            server_cert.certificate_pem().as_bytes(),
            false,
        )?;
        write_file(
            &tls.server_key_file,
            server_cert.private_key_pem().as_bytes(),
            true,
        )?;
        write_file(
            &tls.wrong_host_cert_file,
            wrong_host_cert.certificate_pem().as_bytes(),
            false,
        )?;
        write_file(
            &tls.wrong_host_key_file,
            wrong_host_cert.private_key_pem().as_bytes(),
            true,
        )?;
        write_file(
            &tls.untrusted_ca_file,
            untrusted_ca.certificate_pem().as_bytes(),
            false,
        )?;

        let superuser = make_role(BOOTSTRAP_SUPERUSER, &secrets_dir.join("super.pass"))?;
        let admin = make_role(&options.admin_user, &secrets_dir.join("admin.pass"))?;
        let runtime = make_role(&options.runtime_user, &secrets_dir.join("runtime.pass"))?;

        run_initdb(&binaries, &data_dir, &superuser, options.durable)?;
        write_pg_hba(
            &data_dir,
            &options.database,
            &options.runtime_user,
            options.tcp_auth,
            options.allow_plaintext_tcp,
        )?;

        let (active_cert, active_key) = match options.server_cert_mode {
            ServerCertMode::Valid => (&tls.server_cert_file, &tls.server_key_file),
            ServerCertMode::WrongHost => (&tls.wrong_host_cert_file, &tls.wrong_host_key_file),
        };
        let log_file = dir.path().join("postgres.log");

        let mut last_error = None;
        for _ in 0..STARTUP_ATTEMPTS {
            let port = pick_ephemeral_port()?;
            write_pg_conf(
                &data_dir,
                port,
                &socket_dir,
                active_cert,
                active_key,
                &tls.ca_file,
                options.durable,
            )?;
            match spawn_and_wait(
                &binaries,
                &data_dir,
                &socket_dir,
                port,
                &superuser,
                &log_file,
            ) {
                Ok(child) => {
                    let cluster = Self {
                        binaries,
                        port,
                        database: options.database.clone(),
                        runtime,
                        admin,
                        superuser,
                        tls,
                        data_dir,
                        socket_dir,
                        log_file,
                        child: Some(child),
                        _dir: dir,
                        _slot: slot,
                    };
                    cluster.provision_roles_and_database(options.tcp_auth)?;
                    return Ok(cluster);
                }
                Err(error) => {
                    last_error = Some(error);
                }
            }
        }

        Err(last_error.unwrap_or_else(|| Error::new("postgres failed to start")))
    }

    /// Loopback host (`127.0.0.1`).
    pub fn host(&self) -> &'static str {
        "127.0.0.1"
    }

    /// Ephemeral TCP port on `127.0.0.1`.
    pub fn port(&self) -> u16 {
        self.port
    }

    /// Unix socket directory (`unix_socket_directories`).
    pub fn socket_dir(&self) -> &Path {
        &self.socket_dir
    }

    /// Database name created for Umbel.
    pub fn database(&self) -> &str {
        &self.database
    }

    /// Least-privilege runtime role (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`).
    pub fn runtime(&self) -> &PgRole {
        &self.runtime
    }

    /// Schema-owning admin role (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`).
    pub fn admin(&self) -> &PgRole {
        &self.admin
    }

    /// Bootstrap superuser role (`postgres`), for tests that simulate tampering or inspect
    /// cluster internals.
    pub fn superuser(&self) -> &PgRole {
        &self.superuser
    }

    /// TLS certificate paths for this cluster, including the wrong-host fixture and untrusted CA.
    pub fn tls(&self) -> &PgTls {
        &self.tls
    }

    /// Cluster `PGDATA` directory.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Path to the `postgres` stderr log file.
    pub fn log_file(&self) -> &Path {
        &self.log_file
    }

    /// Resolved binaries backing this cluster.
    pub fn binaries(&self) -> &PgBinaries {
        &self.binaries
    }

    /// Raw output of `postgres --version`.
    pub fn server_version(&self) -> &str {
        self.binaries.server_version()
    }

    /// Parsed PostgreSQL major version.
    pub fn server_major(&self) -> u32 {
        self.binaries.server_major()
    }

    /// Process ID of the running `postgres` postmaster, or `None` if already stopped.
    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().map(Child::id)
    }

    /// Build a `psql` command configured for a verified TCP TLS connection (`verify-full` +
    /// `channel_binding=require`) against this cluster's database as `role`.
    pub fn psql_tcp_command(&self, role: &PgRole) -> Command {
        let mut cmd = base_psql_command(self.binaries.psql());
        cmd.args([
            "-X",
            "-q",
            "-t",
            "-A",
            "-v",
            "ON_ERROR_STOP=1",
            "-h",
            self.host(),
            "-p",
            &self.port.to_string(),
            "-U",
            role.user(),
            "-d",
            &self.database,
        ])
        .env("PGPASSWORD", role.password())
        .env("PGSSLMODE", "verify-full")
        .env("PGSSLROOTCERT", self.tls.ca_file())
        .env("PGCHANNELBINDING", "require")
        .env("PGCONNECT_TIMEOUT", "5");
        cmd
    }

    /// Build a `psql` command connecting over the cluster's Unix socket as `role`.
    pub fn psql_socket_command(&self, role: &PgRole, database: &str) -> Command {
        let mut cmd = base_psql_command(self.binaries.psql());
        cmd.args(["-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-h"])
            .arg(&self.socket_dir)
            .args([
                "-p",
                &self.port.to_string(),
                "-U",
                role.user(),
                "-d",
                database,
            ])
            .env("PGPASSWORD", role.password())
            .env("PGSSLMODE", "disable")
            .env("PGCONNECT_TIMEOUT", "5");
        cmd
    }

    /// Execute `sql` over TCP with `verify-full` TLS and SCRAM channel binding, returning trimmed
    /// stdout.
    ///
    /// # Errors
    /// Returns an error if `psql` cannot be spawned or exits non-zero.
    pub fn run_sql_tcp(&self, role: &PgRole, sql: &str) -> Result<String, Error> {
        let output = self
            .psql_tcp_command(role)
            .args(["-c", sql])
            .output()
            .map_err(|error| Error::new(format!("cannot run psql: {error}")))?;
        checked_psql_output(output, sql)
    }

    /// Execute `sql` over the Unix socket against `database`, returning trimmed stdout.
    ///
    /// # Errors
    /// Returns an error if `psql` cannot be spawned or exits non-zero.
    pub fn run_sql_socket(
        &self,
        role: &PgRole,
        database: &str,
        sql: &str,
    ) -> Result<String, Error> {
        let output = self
            .psql_socket_command(role, database)
            .args(["-c", sql])
            .output()
            .map_err(|error| Error::new(format!("cannot run psql: {error}")))?;
        checked_psql_output(output, sql)
    }

    fn run_sql_socket_stdin(
        &self,
        role: &PgRole,
        database: &str,
        operation: &str,
        sql: &str,
    ) -> Result<String, Error> {
        let mut child = self
            .psql_socket_command(role, database)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| Error::new(format!("cannot spawn psql for {operation}: {error}")))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(sql.as_bytes()).map_err(|error| {
                Error::new(format!("cannot write psql stdin for {operation}: {error}"))
            })?;
        }
        let output = child
            .wait_with_output()
            .map_err(|error| Error::new(format!("cannot wait on psql for {operation}: {error}")))?;
        checked_psql_output(output, operation)
    }

    /// Read PostgreSQL's cluster `system_identifier` from `pg_control_system()` as `role` over
    /// verified TCP TLS.
    ///
    /// # Errors
    /// Returns an error if the query fails.
    pub fn system_identifier(&self, role: &PgRole) -> Result<String, Error> {
        self.run_sql_tcp(
            role,
            "SELECT system_identifier::text FROM pg_control_system();",
        )
    }

    /// Stop the `postgres` process cleanly (fast shutdown) and reap it. Safe to call more than
    /// once; [`Drop`] calls the same routine automatically.
    ///
    /// # Errors
    /// Returns an error if reaping the child fails.
    pub fn shutdown(&mut self) -> Result<(), Error> {
        let Some(mut child) = self.child.take() else {
            return Ok(());
        };
        stop_child(&self.binaries, &self.data_dir, &mut child)
    }

    fn provision_roles_and_database(&self, tcp_auth: TcpAuthMethod) -> Result<(), Error> {
        // Admin always uses SCRAM-SHA-256. Only the runtime role gets an MD5 verifier when
        // building an MD5 negative-auth fixture, because PostgreSQL auto-upgrades `md5` HBA
        // rules to SCRAM-SHA-256 whenever the role holds a SCRAM verifier.
        let runtime_encryption = if tcp_auth == TcpAuthMethod::Md5 {
            "SET password_encryption = 'md5';\n"
        } else {
            ""
        };
        let setup_roles = format!(
            "CREATE ROLE \"{admin}\" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '{admin_pass}';\n\
             {runtime_encryption}\
             CREATE ROLE \"{runtime}\" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '{runtime_pass}';\n",
            admin = self.admin.user(),
            admin_pass = self.admin.password(),
            runtime = self.runtime.user(),
            runtime_pass = self.runtime.password(),
        );
        self.run_sql_socket_stdin(&self.superuser, "postgres", "provision roles", &setup_roles)?;

        let create_db = format!(
            "CREATE DATABASE \"{db}\" OWNER \"{admin}\" ENCODING 'UTF8';\n",
            db = self.database,
            admin = self.admin.user(),
        );
        self.run_sql_socket_stdin(&self.superuser, "postgres", "create database", &create_db)?;

        let lock_down = format!(
            "REVOKE ALL ON DATABASE \"{db}\" FROM PUBLIC;\n\
             REVOKE CREATE ON SCHEMA public FROM PUBLIC;\n\
             GRANT CONNECT ON DATABASE \"{db}\" TO \"{runtime}\";\n",
            db = self.database,
            runtime = self.runtime.user(),
        );
        self.run_sql_socket_stdin(
            &self.superuser,
            &self.database,
            "lock down public privileges",
            &lock_down,
        )?;
        Ok(())
    }
}

impl Drop for PgCluster {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

fn validate_options(options: &PgClusterOptions) -> Result<(), Error> {
    validate_identifier(&options.database, "database")?;
    validate_identifier(&options.admin_user, "admin_user")?;
    validate_identifier(&options.runtime_user, "runtime_user")?;
    if options.admin_user == options.runtime_user {
        return Err(Error::new("admin_user and runtime_user must be distinct"));
    }
    if options.admin_user == BOOTSTRAP_SUPERUSER || options.runtime_user == BOOTSTRAP_SUPERUSER {
        return Err(Error::new(format!(
            "admin_user and runtime_user must differ from `{BOOTSTRAP_SUPERUSER}`"
        )));
    }
    Ok(())
}

fn validate_identifier(name: &str, kind: &str) -> Result<(), Error> {
    if name.is_empty() || name.len() > 63 {
        return Err(Error::new(format!("{kind} must be 1 to 63 bytes")));
    }
    let mut bytes = name.bytes();
    let first = bytes.next().unwrap_or(b'0');
    if !(first.is_ascii_lowercase() || first == b'_')
        || !bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err(Error::new(format!(
            "{kind} `{name}` must match ^[a-z_][a-z0-9_]{{0,62}}$"
        )));
    }
    Ok(())
}

fn make_role(user: &str, password_file: &Path) -> Result<PgRole, Error> {
    let password = random_hex(24)?;
    write_file(password_file, password.as_bytes(), true)?;
    Ok(PgRole {
        user: user.to_owned(),
        password,
        password_file: password_file.to_path_buf(),
    })
}

fn run_initdb(
    binaries: &PgBinaries,
    data_dir: &Path,
    superuser: &PgRole,
    durable: bool,
) -> Result<(), Error> {
    let mut cmd = Command::new(binaries.initdb());
    cmd.arg("-D")
        .arg(data_dir)
        .args(["-U", superuser.user(), "--auth=scram-sha-256"])
        .arg("--pwfile")
        .arg(superuser.password_file())
        .args(["--encoding=UTF8", "--locale=C"]);
    if !durable {
        cmd.arg("--no-sync");
    }
    let output = cmd
        .output()
        .map_err(|error| Error::new(format!("cannot run initdb: {error}")))?;
    if !output.status.success() {
        return Err(Error::new(format!(
            "initdb failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(())
}

fn base_psql_command(psql: &Path) -> Command {
    let mut cmd = Command::new(psql);
    for var in LIBPQ_ENV_VARS {
        cmd.env_remove(var);
    }
    // Never hang prompting interactively on stdin/tty if a negative test omits PGPASSWORD.
    cmd.arg("-w");
    cmd
}

fn write_pg_hba(
    data_dir: &Path,
    database: &str,
    runtime_user: &str,
    tcp_auth: TcpAuthMethod,
    allow_plaintext_tcp: bool,
) -> Result<(), Error> {
    let method = tcp_auth.as_hba();
    let mut lines = vec!["# Generated by umbel-testkit-pg".to_owned()];
    // Negative-auth overrides (`trust`, `password`, `md5`) and optional plaintext TCP apply ONLY
    // to the runtime role on the fixture database; privileged roles (`postgres`, `umbel_admin`)
    // always require TLS + `scram-sha-256` over TCP and `scram-sha-256` on the Unix socket.
    if tcp_auth != TcpAuthMethod::ScramSha256 {
        lines.push(format!(
            "hostssl   {database} {runtime_user} 127.0.0.1/32 {method}"
        ));
    }
    lines.push("hostssl   all all 127.0.0.1/32 scram-sha-256".to_owned());
    if allow_plaintext_tcp {
        lines.push(format!(
            "hostnossl {database} {runtime_user} 127.0.0.1/32 {method}"
        ));
    }
    lines.push("hostnossl all all 127.0.0.1/32 reject".to_owned());
    if tcp_auth == TcpAuthMethod::Md5 {
        lines.push(format!("local     {database} {runtime_user} md5"));
    }
    lines.push("local     all all              scram-sha-256".to_owned());
    let hba = format!("{}\n", lines.join("\n"));
    write_file(&data_dir.join("pg_hba.conf"), hba.as_bytes(), true)
}

fn pg_conf_quote(path: &Path) -> Result<String, Error> {
    let raw = path
        .to_str()
        .ok_or_else(|| Error::new(format!("non-UTF-8 path: {}", path.display())))?;
    if raw.contains('\n') || raw.contains('\r') || raw.contains('\0') {
        return Err(Error::new(format!(
            "path contains control characters: {}",
            path.display()
        )));
    }
    Ok(raw.replace('\\', "\\\\").replace('\'', "''"))
}

fn write_pg_conf(
    data_dir: &Path,
    port: u16,
    socket_dir: &Path,
    cert_file: &Path,
    key_file: &Path,
    ca_file: &Path,
    durable: bool,
) -> Result<(), Error> {
    let durability = if durable {
        ""
    } else {
        "fsync = off\n\
         synchronous_commit = off\n\
         full_page_writes = off\n"
    };
    let conf = format!(
        "# Generated by umbel-testkit-pg\n\
         listen_addresses = '127.0.0.1'\n\
         port = {port}\n\
         unix_socket_directories = '{sock}'\n\
         unix_socket_permissions = 0700\n\
         max_connections = 100\n\
         ssl = on\n\
         ssl_cert_file = '{cert}'\n\
         ssl_key_file = '{key}'\n\
         ssl_ca_file = '{ca}'\n\
         ssl_min_protocol_version = 'TLSv1.2'\n\
         password_encryption = 'scram-sha-256'\n\
         logging_collector = off\n\
         {durability}",
        sock = pg_conf_quote(socket_dir)?,
        cert = pg_conf_quote(cert_file)?,
        key = pg_conf_quote(key_file)?,
        ca = pg_conf_quote(ca_file)?,
    );
    write_file(
        &data_dir.join("postgresql.auto.conf"),
        conf.as_bytes(),
        true,
    )
}

fn pick_ephemeral_port() -> Result<u16, Error> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|error| Error::new(format!("cannot bind 127.0.0.1:0: {error}")))?;
    let addr = listener
        .local_addr()
        .map_err(|error| Error::new(format!("cannot read bound port: {error}")))?;
    Ok(addr.port())
}

fn spawn_and_wait(
    binaries: &PgBinaries,
    data_dir: &Path,
    socket_dir: &Path,
    port: u16,
    superuser: &PgRole,
    log_file: &Path,
) -> Result<Child, Error> {
    let log_out = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(log_file)
        .map_err(|error| Error::new(format!("cannot open {}: {error}", log_file.display())))?;
    let log_err = log_out
        .try_clone()
        .map_err(|error| Error::new(format!("cannot clone log handle: {error}")))?;

    let mut child = Command::new(binaries.postgres())
        .arg("-D")
        .arg(data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_out))
        .stderr(Stdio::from(log_err))
        .spawn()
        .map_err(|error| Error::new(format!("cannot spawn postgres: {error}")))?;

    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| Error::new(format!("cannot poll postgres: {error}")))?
        {
            return Err(Error::new(format!(
                "postgres exited early ({status}); log:\n{}",
                read_log_tail(log_file)
            )));
        }

        let probe = base_psql_command(binaries.psql())
            .args(["-X", "-q", "-t", "-A", "-h"])
            .arg(socket_dir)
            .args([
                "-p",
                &port.to_string(),
                "-U",
                superuser.user(),
                "-d",
                "postgres",
                "-c",
                "SELECT 1",
            ])
            .env("PGPASSWORD", superuser.password())
            .env("PGSSLMODE", "disable")
            .env("PGCONNECT_TIMEOUT", "2")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        if let Ok(status) = probe
            && status.success()
        {
            return Ok(child);
        }

        if Instant::now() >= deadline {
            let _ = stop_child(binaries, data_dir, &mut child);
            return Err(Error::new(format!(
                "postgres did not become ready within {}s; log:\n{}",
                READY_TIMEOUT.as_secs(),
                read_log_tail(log_file)
            )));
        }
        thread::sleep(READY_POLL_INTERVAL);
    }
}

fn stop_child(binaries: &PgBinaries, data_dir: &Path, child: &mut Child) -> Result<(), Error> {
    if let Ok(Some(_)) = child.try_wait() {
        return Ok(());
    }
    if let Some(pg_ctl) = binaries.pg_ctl() {
        let _ = Command::new(pg_ctl)
            .arg("-D")
            .arg(data_dir)
            .args(["-m", "fast", "-w", "-t", "15", "stop"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return Ok(()),
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
                Ok(None) => break,
                Err(error) => {
                    return Err(Error::new(format!("cannot poll postgres on stop: {error}")));
                }
            }
        }
    }
    let _ = child.kill();
    child
        .wait()
        .map_err(|error| Error::new(format!("cannot reap postgres: {error}")))?;
    Ok(())
}

fn checked_psql_output(output: Output, sql: &str) -> Result<String, Error> {
    if !output.status.success() {
        return Err(Error::new(format!(
            "psql failed ({}) for `{sql}`: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn read_log_tail(log_file: &Path) -> String {
    let Ok(mut file) = File::open(log_file) else {
        return "<log unreadable>".to_owned();
    };
    let mut text = String::new();
    let _ = std::io::Read::read_to_string(&mut file, &mut text);
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(40);
    lines[start..].join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_postgresql_major_versions() {
        assert_eq!(
            parse_major_version("postgres (PostgreSQL) 16.15 (Ubuntu 16.15-1.pgdg24.04+1)"),
            Some(16)
        );
        assert_eq!(
            parse_major_version("postgres (PostgreSQL) 17.11 (Homebrew)"),
            Some(17)
        );
        assert_eq!(parse_major_version("postgres (PostgreSQL) 18.7"), Some(18));
        assert_eq!(parse_major_version("postgres (PostgreSQL) 19.0"), Some(19));
        assert_eq!(
            parse_major_version("postgres (PostgreSQL) 19beta1"),
            Some(19)
        );
        assert_eq!(parse_major_version("unknown binary"), None);
    }

    #[test]
    fn rejects_invalid_identifiers() {
        assert!(validate_identifier("umbel_runtime", "role").is_ok());
        assert!(validate_identifier("", "role").is_err());
        assert!(validate_identifier("Upper", "role").is_err());
        assert!(validate_identifier("a; DROP TABLE x;", "role").is_err());
        assert!(validate_identifier("1abc", "role").is_err());
    }

    #[test]
    fn quotes_pg_conf_backslashes_and_single_quotes() {
        assert_eq!(
            pg_conf_quote(Path::new(r"/tmp/a'b\c")).expect("quote"),
            r"/tmp/a''b\\c"
        );
    }

    #[test]
    fn base_psql_command_clears_inherited_libpq_routing_vars() {
        let cmd = base_psql_command(Path::new("psql"));
        let removed: Vec<&str> = cmd
            .get_envs()
            .filter_map(|(k, v)| v.is_none().then(|| k.to_str()).flatten())
            .collect();
        assert!(removed.contains(&"PGHOSTADDR"));
        assert!(removed.contains(&"PGHOST"));
        assert!(removed.contains(&"PGSERVICE"));
        assert!(removed.contains(&"PGSSLMODE"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn start_with_missing_or_full_shm_falls_back_to_normal_temp_dir() {
        use crate::resources::{
            LINUX_SHM_DIR, MIN_SHM_FREE_BYTES, materialize_temp_dir, plan_temp_dir, probe_shm,
        };

        let gate = ClusterGate::new(2);
        let normal = std::env::temp_dir();

        // Missing `/dev/shm` path -> falls back to normal temporary folder.
        let missing_shm = normal.join("umbel-nonexistent-shm-dir");
        let [missing_cluster] =
            PgCluster::start_many_with_gate([PgClusterOptions::new()], &gate, |durable| {
                let (writable, avail) = probe_shm(&missing_shm);
                let plan = plan_temp_dir(
                    None,
                    durable,
                    Some(&missing_shm),
                    writable,
                    avail,
                    MIN_SHM_FREE_BYTES,
                    normal.clone(),
                );
                materialize_temp_dir(plan)
            })
            .expect("start cluster with missing shm fallback");
        assert!(
            missing_cluster.data_dir().starts_with(&normal),
            "expected fallback under {}, got {}",
            normal.display(),
            missing_cluster.data_dir().display()
        );
        drop(missing_cluster);

        // `/dev/shm` too full (`min_shm_free_bytes = u64::MAX`) -> falls back to normal temp dir.
        let shm = Path::new(LINUX_SHM_DIR);
        let [full_cluster] =
            PgCluster::start_many_with_gate([PgClusterOptions::new()], &gate, |durable| {
                let (writable, avail) = probe_shm(shm);
                let plan = plan_temp_dir(
                    None,
                    durable,
                    Some(shm),
                    writable,
                    avail,
                    u64::MAX,
                    normal.clone(),
                );
                materialize_temp_dir(plan)
            })
            .expect("start cluster with full shm fallback");
        assert!(
            full_cluster.data_dir().starts_with(&normal),
            "expected fallback under {} when shm is too full, got {}",
            normal.display(),
            full_cluster.data_dir().display()
        );
    }

    // Windows CI runs `cargo test -p umbel-testkit-pg --lib` without PostgreSQL installed
    // (`.github/workflows/umbel.yml`), so live-server unit tests stay off Windows.
    #[cfg(not(windows))]
    #[test]
    fn start_many_with_gate_blocks_third_start_before_creating_dir_until_one_drops() {
        use std::sync::mpsc;

        let gate = ClusterGate::new(2);
        let [c1, c2] = PgCluster::start_many_with_gate(
            [PgClusterOptions::new(), PgClusterOptions::new()],
            &gate,
            create_cluster_dir,
        )
        .expect("start first two clusters");

        let (dir_created_tx, dir_created_rx) = mpsc::channel();
        let (started_tx, started_rx) = mpsc::channel();
        let gate_third = Arc::clone(&gate);
        let third = thread::spawn(move || {
            let [c3] = PgCluster::start_many_with_gate(
                [PgClusterOptions::new()],
                &gate_third,
                |durable| {
                    let _ = dir_created_tx.send(());
                    create_cluster_dir(durable)
                },
            )
            .expect("start third cluster after drop");
            let _ = started_tx.send(c3.run_sql_tcp(c3.runtime(), "SELECT 1;").expect("SELECT 1"));
            drop(c3);
        });

        // Wait until the third start is actually blocked in the gate's waiter queue.
        let deadline = Instant::now() + Duration::from_secs(5);
        while gate.waiter_count() == 0 {
            assert!(
                Instant::now() < deadline,
                "third start did not block on limit-2 gate"
            );
            thread::sleep(Duration::from_millis(5));
        }
        assert!(
            dir_created_rx
                .recv_timeout(Duration::from_millis(100))
                .is_err(),
            "third start must not create its temp dir while blocked on the gate"
        );

        drop(c1);
        dir_created_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("third start must proceed to temp dir creation once one cluster drops");
        let answer = started_rx
            .recv_timeout(Duration::from_secs(30))
            .expect("third cluster must finish starting");
        assert_eq!(answer, "1");
        third.join().expect("join third cluster thread");
        drop(c2);
    }
}
