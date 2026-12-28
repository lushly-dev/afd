//! `umbel-testkit-pg`: throwaway local PostgreSQL clusters and SoftHSM PKCS#11 tokens for Umbel's
//! phase 6 backend tests (phase 6 specification, sections 1 and 9, step 3, D147).
//!
//! **Test-only.** Use it from `[dev-dependencies]` only; this crate is `publish = false`,
//! quarantined in the release inventory with no route, and ships no binary.
//!
//! - [`PgCluster::start`] initialises a temporary PostgreSQL cluster from the system's `initdb`
//!   and `postgres` binaries (never downloading a server), configures TLS from a fresh per-cluster
//!   [`TestCa`], enforces `hostssl` with `scram-sha-256` on `127.0.0.1`, and creates least-privilege
//!   runtime and admin roles.
//! - [`SoftHsmToken::new`] initialises a temporary SoftHSM token via `softhsm2-util` with an
//!   isolated `softhsm2.conf` and locates the PKCS#11 module library.
//! - Missing binaries always fail closed with an [`Error`]; nothing is ever skipped.
//! - Dropping a [`PgCluster`] stops and reaps its `postgres` process and removes its temporary
//!   directory; dropping a [`SoftHsmToken`] removes its temporary token directory.

mod ca;
mod pg;
mod resources;
mod softhsm;

use std::fmt;
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub use ca::{IssuedCertificate, TestCa, WRONG_HOST_NAME};
pub use pg::{
    PgBinaries, PgCluster, PgClusterOptions, PgRole, PgTls, ServerCertMode, TcpAuthMethod,
};
pub use resources::DEFAULT_MAX_CLUSTERS;
pub use softhsm::{SoftHsmBinaries, SoftHsmToken};

/// Why a test cluster or SoftHSM token could not be started or configured.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(String);

impl Error {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "umbel-testkit-pg: {}", self.0)
    }
}

impl std::error::Error for Error {}

pub(crate) fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

pub(crate) fn random_bytes(len: usize) -> Result<Vec<u8>, Error> {
    let mut buf = vec![0u8; len];
    getrandom::fill(&mut buf)
        .map_err(|error| Error::new(format!("OS randomness failed: {error}")))?;
    Ok(buf)
}

pub(crate) fn random_hex(byte_len: usize) -> Result<String, Error> {
    let bytes = random_bytes(byte_len)?;
    let mut out = String::with_capacity(byte_len * 2);
    for byte in bytes {
        use fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
}

pub(crate) fn write_file(path: &Path, content: &[u8], secret: bool) -> Result<(), Error> {
    fs::write(path, content)
        .map_err(|error| Error::new(format!("cannot write {}: {error}", path.display())))?;
    if secret {
        set_owner_only_file(path)?;
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn set_owner_only_file(path: &Path) -> Result<(), Error> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|error| Error::new(format!("cannot chmod 0600 {}: {error}", path.display())))
}

#[cfg(not(unix))]
pub(crate) fn set_owner_only_file(_path: &Path) -> Result<(), Error> {
    Ok(())
}

#[cfg(unix)]
pub(crate) fn set_owner_only_dir(path: &Path) -> Result<(), Error> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .map_err(|error| Error::new(format!("cannot chmod 0700 {}: {error}", path.display())))
}

#[cfg(not(unix))]
pub(crate) fn set_owner_only_dir(_path: &Path) -> Result<(), Error> {
    Ok(())
}

pub(crate) fn find_on_path(binary: &str) -> Option<std::path::PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(executable_name(binary));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub(crate) fn executable_name(binary: &str) -> String {
    if cfg!(windows) {
        format!("{binary}.exe")
    } else {
        binary.to_owned()
    }
}
