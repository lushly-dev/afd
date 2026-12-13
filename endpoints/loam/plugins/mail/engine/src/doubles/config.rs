//! File-backed sign-ins (`LOAM_MAIL_TEST_SECRETS`) and loopback endpoint
//! overrides (`LOAM_MAIL_TEST_ENDPOINTS`) for `test-doubles` builds
//! (plugin.spec.md, section 12.4).
//!
//! Security boundary:
//! - Both environment variables must be set together, or neither. Setting only
//!   one refuses to start, so a real keychain password is never sent in clear
//!   to a loopback port, and a test password is never sent to a real provider.
//! - Every host in the endpoints file must be an IP literal in `127.0.0.0/8` or
//!   `::1`. Hostnames (including `localhost`) and any non-loopback IP address
//!   are refused at start.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fmt;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::home::{Home, create_private_dir, create_private_file, open_private_file};
use crate::provider::http::{UnsubscribeOutcome, UnsubscribePoster};
use crate::secrets::{Secrets, SecretsError};
use crate::tokens::random_hex;

/// Environment variable naming the file-backed test secrets store.
pub const TEST_SECRETS_VAR: &str = "LOAM_MAIL_TEST_SECRETS";

/// Environment variable naming the loopback test endpoints JSON file.
pub const TEST_ENDPOINTS_VAR: &str = "LOAM_MAIL_TEST_ENDPOINTS";

/// Optional fixture file inside the engine's home directory (`<home>/test-doubles.json`)
/// read by `test-doubles` builds when neither `LOAM_MAIL_TEST_SECRETS` nor
/// `LOAM_MAIL_TEST_ENDPOINTS` is set (e.g., when launched under a clean environment
/// that strips custom variables). Never compiled into release builds.
pub const TEST_DOUBLES_FILE: &str = "test-doubles.json";

/// Maximum byte size accepted for `<home>/test-doubles.json` and `LOAM_MAIL_TEST_ENDPOINTS`.
const MAX_FIXTURE_BYTES: usize = 64 * 1024;

/// Maximum byte size accepted for `LOAM_MAIL_TEST_SECRETS`.
const MAX_SECRETS_BYTES: usize = 1024 * 1024;

/// JSON schema of `<home>/test-doubles.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HomeTestDoubles {
    endpoints: PathBuf,
    secrets: PathBuf,
}

/// Opens `path` as a regular file without following symlinks, reparse points, or blocking on FIFOs.
fn open_regular_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    let file: std::fs::File = {
        use rustix::fs::{Mode, OFlags, open};
        let fd = open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(std::io::Error::from)?;
        fd.into()
    };
    #[cfg(windows)]
    let file: std::fs::File = {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT: opens a symlink/junction/reparse point itself so the
        // attribute check below rejects it rather than following it.
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(0x0020_0000)
            .open(path)?
    };
    #[cfg(not(any(unix, windows)))]
    let file: std::fs::File = std::fs::OpenOptions::new().read(true).open(path)?;

    let meta = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "reparse points are refused",
            ));
        }
    }
    if meta.is_file() {
        Ok(file)
    } else {
        Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "not a regular file",
        ))
    }
}

/// Reads UTF-8 text from a regular, non-link file capped at `max_bytes`.
fn read_regular_text_bounded(path: &Path, max_bytes: usize) -> std::io::Result<String> {
    let file = open_regular_no_follow(path)?;
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("exceeds the {max_bytes}-byte limit"),
        ));
    }
    String::from_utf8(bytes)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))
}

/// One loopback TCP endpoint (`host` IP literal + non-zero `port`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EndpointAddr {
    /// Loopback IP literal (`127.0.0.0/8` or `::1`).
    pub host: String,
    /// Non-zero TCP port.
    pub port: u16,
}

impl EndpointAddr {
    /// Builds a validated loopback address.
    ///
    /// # Errors
    /// When `host` is not a loopback IP literal (`127.0.0.0/8` or `::1`) or
    /// `port` is 0.
    pub fn validated(&self, label: &str) -> Result<SocketAddr, String> {
        let ip = parse_loopback_ip(&self.host)
            .map_err(|reason| format!("{label} endpoint host `{}` refused: {reason}", self.host))?;
        if self.port == 0 {
            return Err(format!("{label} endpoint port must be non-zero"));
        }
        Ok(SocketAddr::new(ip, self.port))
    }
}

/// Parses `host` strictly as a loopback IP literal (`127.0.0.0/8` or `::1`).
/// Refuses hostnames (including `localhost`), brackets, ports, IPv4-mapped
/// IPv6, and any non-loopback address.
///
/// # Errors
/// Returns a human-readable explanation of why `host` was refused.
pub fn parse_loopback_ip(host: &str) -> Result<IpAddr, String> {
    let ip: IpAddr = host.parse().map_err(|_| {
        "must be an IP literal in 127.0.0.0/8 or ::1 (hostnames such as localhost are refused)"
            .to_string()
    })?;
    let is_loopback = match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback(),
    };
    if !is_loopback {
        return Err("must be in 127.0.0.0/8 or ::1".to_string());
    }
    Ok(ip)
}

/// Endpoints read from `LOAM_MAIL_TEST_ENDPOINTS`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TestEndpoints {
    /// Scripted IMAP server on loopback (plain TCP).
    pub imap: EndpointAddr,
    /// Optional scripted SMTP server on loopback (plain TCP).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smtp: Option<EndpointAddr>,
    /// Optional scripted HTTP one-click unsubscribe target on loopback (plain TCP).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http: Option<EndpointAddr>,
    /// Optional scripted Gmail API + OAuth token server on loopback (plain HTTP).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gmail: Option<EndpointAddr>,
}

/// Validated socket addresses from [`TestEndpoints`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedEndpoints {
    /// Loopback socket address for IMAP.
    pub imap: SocketAddr,
    /// Optional loopback socket address for SMTP.
    pub smtp: Option<SocketAddr>,
    /// Optional loopback socket address for one-click HTTP unsubscribe.
    pub http: Option<SocketAddr>,
    /// Optional loopback socket address for the scripted Gmail API double.
    pub gmail: Option<SocketAddr>,
}

impl TestEndpoints {
    /// Reads and validates a `LOAM_MAIL_TEST_ENDPOINTS` JSON file.
    ///
    /// # Errors
    /// When the file cannot be read, is not valid JSON, or any endpoint host
    /// is not a loopback IP literal (`127.0.0.0/8` or `::1`) or has port 0.
    pub fn load(path: &Path) -> Result<ValidatedEndpoints, String> {
        let text = read_regular_text_bounded(path, MAX_FIXTURE_BYTES).map_err(|error| {
            format!(
                "could not read {TEST_ENDPOINTS_VAR} at `{}`: {error}",
                path.display()
            )
        })?;
        let parsed: Self = serde_json::from_str(&text).map_err(|error| {
            format!(
                "{TEST_ENDPOINTS_VAR} at `{}` is not valid JSON: {error}",
                path.display()
            )
        })?;
        parsed.validate()
    }

    /// Validates every endpoint in this structure.
    ///
    /// # Errors
    /// When any endpoint is not a loopback IP literal with a non-zero port.
    pub fn validate(&self) -> Result<ValidatedEndpoints, String> {
        let imap = self.imap.validated("imap")?;
        let smtp = match &self.smtp {
            Some(addr) => Some(addr.validated("smtp")?),
            None => None,
        };
        let http = match &self.http {
            Some(addr) => Some(addr.validated("http")?),
            None => None,
        };
        let gmail = match &self.gmail {
            Some(addr) => Some(addr.validated("gmail")?),
            None => None,
        };
        Ok(ValidatedEndpoints {
            imap,
            smtp,
            http,
            gmail,
        })
    }
}

/// File-backed [`Secrets`] store for `LOAM_MAIL_TEST_SECRETS`.
///
/// Stores a JSON object mapping `<provider>:<address>` to secret strings.
/// Created as its owner's alone.
pub struct FileSecrets {
    path: PathBuf,
    guard: Mutex<()>,
}

impl fmt::Debug for FileSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileSecrets")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl FileSecrets {
    /// Creates a file-backed secrets store at `path`. The file need not exist
    /// until the first [`Secrets::set`].
    #[must_use]
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            guard: Mutex::new(()),
        }
    }

    /// The path to the backing file.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn read_map(&self) -> Result<BTreeMap<String, String>, SecretsError> {
        match read_regular_text_bounded(&self.path, MAX_SECRETS_BYTES) {
            Ok(text) => {
                if text.trim().is_empty() {
                    return Ok(BTreeMap::new());
                }
                serde_json::from_str(&text).map_err(|_| SecretsError::Refused)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(_) => Err(SecretsError::Refused),
        }
    }

    fn lock_store(&self) -> Result<std::fs::File, SecretsError> {
        if let Some(parent) = self.path.parent()
            && !parent.as_os_str().is_empty()
        {
            create_private_dir(parent).map_err(|_| SecretsError::Refused)?;
        }
        let mut lock_os = self.path.as_os_str().to_os_string();
        lock_os.push(".lock");
        let lock_path = PathBuf::from(lock_os);
        let lock = open_private_file(&lock_path).map_err(|_| SecretsError::Refused)?;
        lock.lock().map_err(|_| SecretsError::Refused)?;
        Ok(lock)
    }

    fn unique_temp_path(&self) -> Result<PathBuf, SecretsError> {
        let nonce = random_hex(8).map_err(|_| SecretsError::Refused)?;
        let base = self
            .path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("secrets");
        let name = format!(".{base}.{}.{nonce}.tmp", std::process::id());
        Ok(match self.path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent.join(name),
            _ => PathBuf::from(name),
        })
    }

    fn write_map(&self, map: &BTreeMap<String, String>) -> Result<(), SecretsError> {
        if let Some(parent) = self.path.parent()
            && !parent.as_os_str().is_empty()
        {
            create_private_dir(parent).map_err(|_| SecretsError::Refused)?;
        }
        let body = serde_json::to_string_pretty(map).map_err(|_| SecretsError::Refused)?;
        if body.len() > MAX_SECRETS_BYTES {
            return Err(SecretsError::Refused);
        }
        let temp = self.unique_temp_path()?;
        let write_result = (|| -> std::io::Result<()> {
            let mut file = create_private_file(&temp)?;
            file.write_all(body.as_bytes())?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temp, &self.path)?;
            Ok(())
        })();
        if write_result.is_err() {
            let _ = std::fs::remove_file(&temp);
            return Err(SecretsError::Refused);
        }
        Ok(())
    }
}

impl Secrets for FileSecrets {
    fn get(&self, key: &str) -> Result<Option<String>, SecretsError> {
        let _guard = self.guard.lock().unwrap_or_else(PoisonError::into_inner);
        let _file_lock = match std::fs::metadata(&self.path) {
            Ok(_) => Some(self.lock_store()?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err(SecretsError::Refused),
        };
        Ok(self.read_map()?.get(key).cloned())
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretsError> {
        let _guard = self.guard.lock().unwrap_or_else(PoisonError::into_inner);
        let _file_lock = self.lock_store()?;
        let mut map = self.read_map()?;
        map.insert(key.to_string(), secret.to_string());
        self.write_map(&map)
    }

    fn delete(&self, key: &str) -> Result<(), SecretsError> {
        let _guard = self.guard.lock().unwrap_or_else(PoisonError::into_inner);
        let _file_lock = self.lock_store()?;
        let mut map = self.read_map()?;
        if map.remove(key).is_some() {
            self.write_map(&map)?;
        }
        Ok(())
    }
}

/// An [`UnsubscribePoster`] used when `LOAM_MAIL_TEST_ENDPOINTS` omits `http`:
/// refuses to post rather than falling back to a real internet HTTPS request.
#[derive(Debug, Default)]
pub struct RefusingPoster;

#[async_trait]
impl UnsubscribePoster for RefusingPoster {
    async fn post_one_click(&self, _url: &str) -> UnsubscribeOutcome {
        UnsubscribeOutcome::Failed(
            "no `http` test endpoint is configured in LOAM_MAIL_TEST_ENDPOINTS",
        )
    }
}

/// Active test-double wiring loaded from `LOAM_MAIL_TEST_SECRETS` and
/// `LOAM_MAIL_TEST_ENDPOINTS`.
#[derive(Debug)]
pub struct TestDoubleConfig {
    /// File-backed sign-in store.
    pub secrets: FileSecrets,
    /// Validated loopback endpoints.
    pub endpoints: ValidatedEndpoints,
}

impl TestDoubleConfig {
    /// Reads `LOAM_MAIL_TEST_SECRETS` and `LOAM_MAIL_TEST_ENDPOINTS` via
    /// `variable` (`std::env::var_os` in production):
    /// - Neither set -> `Ok(None)` (use real keychain and providers).
    /// - Exactly one set (even if empty or non-Unicode) -> `Err(...)` (refuse to start).
    /// - Either set to an empty value -> `Err(...)` (never fall back to real providers).
    /// - Both set to non-empty paths -> validates endpoints and returns `Ok(Some(config))`.
    ///
    /// # Errors
    /// When only one variable is set, either value is empty, or the endpoints
    /// file is invalid or names anything other than a loopback IP literal.
    pub fn from_env(variable: impl Fn(&str) -> Option<OsString>) -> Result<Option<Self>, String> {
        let secrets = variable(TEST_SECRETS_VAR);
        let endpoints = variable(TEST_ENDPOINTS_VAR);
        match (secrets, endpoints) {
            (None, None) => Ok(None),
            (Some(_), None) => Err(format!(
                "{TEST_SECRETS_VAR} is set without {TEST_ENDPOINTS_VAR}: set both or neither so test credentials are never sent to a real provider"
            )),
            (None, Some(_)) => Err(format!(
                "{TEST_ENDPOINTS_VAR} is set without {TEST_SECRETS_VAR}: set both or neither so keychain credentials are never sent in clear to a loopback port"
            )),
            (Some(secrets_path), Some(endpoints_path)) => {
                if secrets_path.is_empty() {
                    return Err(format!("{TEST_SECRETS_VAR} must not be empty"));
                }
                if endpoints_path.is_empty() {
                    return Err(format!("{TEST_ENDPOINTS_VAR} must not be empty"));
                }
                let endpoints_buf = PathBuf::from(endpoints_path);
                let endpoints = TestEndpoints::load(&endpoints_buf)?;
                Ok(Some(Self {
                    secrets: FileSecrets::new(PathBuf::from(secrets_path)),
                    endpoints,
                }))
            }
        }
    }

    /// Reads `<home>/test-doubles.json` when present in `home`.
    /// - Missing file -> `Ok(None)`.
    /// - Symlink, directory, oversized file, invalid JSON, non-absolute path, or
    ///   non-loopback endpoint -> `Err(...)` (fail closed; never fall back to real providers).
    ///
    /// # Errors
    /// When the fixture file exists and cannot be read safely or fails validation.
    pub fn from_home(home: &Home) -> Result<Option<Self>, String> {
        let path = home.root().join(TEST_DOUBLES_FILE);
        let text = match read_regular_text_bounded(&path, MAX_FIXTURE_BYTES) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(format!(
                    "could not read `{}` (must be a regular, bounded UTF-8 file, never a symlink): {error}",
                    path.display()
                ));
            }
        };
        let fixture: HomeTestDoubles = serde_json::from_str(&text).map_err(|error| {
            format!("invalid test-doubles fixture `{}`: {error}", path.display())
        })?;
        if fixture.endpoints.as_os_str().is_empty() || !fixture.endpoints.is_absolute() {
            return Err(format!(
                "`{}` `endpoints` must be a non-empty absolute path",
                path.display()
            ));
        }
        if fixture.secrets.as_os_str().is_empty() || !fixture.secrets.is_absolute() {
            return Err(format!(
                "`{}` `secrets` must be a non-empty absolute path",
                path.display()
            ));
        }
        let endpoints = TestEndpoints::load(&fixture.endpoints)?;
        Ok(Some(Self {
            secrets: FileSecrets::new(fixture.secrets),
            endpoints,
        }))
    }

    /// Loads test-double wiring from environment variables first ([`Self::from_env`]),
    /// falling back to `<home>/test-doubles.json` ([`Self::from_home`]) only when
    /// neither environment variable is set.
    ///
    /// # Errors
    /// Propagates any error from [`Self::from_env`] or [`Self::from_home`].
    pub fn from_env_or_home(
        variable: impl Fn(&str) -> Option<OsString>,
        home: Option<&Home>,
    ) -> Result<Option<Self>, String> {
        if let Some(config) = Self::from_env(variable)? {
            return Ok(Some(config));
        }
        match home {
            Some(home) => Self::from_home(home),
            None => Ok(None),
        }
    }

    /// Canonical transport tag written to `server.json` and compared before
    /// CLI forwarding so calls never cross real and test-double transports or
    /// mismatched test endpoints.
    #[must_use]
    pub fn transport_tag(&self) -> String {
        let smtp = self
            .endpoints
            .smtp
            .map_or_else(|| "none".to_string(), |a| a.to_string());
        let http = self
            .endpoints
            .http
            .map_or_else(|| "none".to_string(), |a| a.to_string());
        let secrets_path = self.secrets.path();
        let secrets = std::fs::canonicalize(secrets_path).unwrap_or_else(|_| {
            match (secrets_path.parent(), secrets_path.file_name()) {
                (Some(parent), Some(name)) if !parent.as_os_str().is_empty() => {
                    std::fs::canonicalize(parent)
                        .map_or_else(|_| secrets_path.to_path_buf(), |canon| canon.join(name))
                }
                _ => secrets_path.to_path_buf(),
            }
        });
        let gmail_part = self
            .endpoints
            .gmail
            .map_or_else(String::new, |a| format!(";gmail={a}"));
        format!(
            "test-doubles:imap={};smtp={smtp};http={http}{gmail_part};secrets={}",
            self.endpoints.imap,
            secrets.display()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_ip_literal_validation_is_strict() {
        for ok in ["127.0.0.1", "127.0.0.2", "127.255.255.254", "::1"] {
            assert!(parse_loopback_ip(ok).is_ok(), "{ok} should be accepted");
        }
        for bad in [
            "",
            "localhost",
            "imap.mail.me.com",
            "127.0.0.1:993",
            "[::1]",
            "0.0.0.0",
            "10.0.0.1",
            "192.168.1.1",
            "8.8.8.8",
            "::",
            "::ffff:127.0.0.1",
            "fe80::1",
        ] {
            assert!(parse_loopback_ip(bad).is_err(), "{bad} must be refused");
        }
    }

    #[test]
    fn port_zero_is_refused() {
        let addr = EndpointAddr {
            host: "127.0.0.1".to_string(),
            port: 0,
        };
        assert!(addr.validated("imap").is_err());
    }

    #[test]
    fn both_or_neither_and_empty_env_vars_enforced() {
        assert!(TestDoubleConfig::from_env(|_| None).unwrap().is_none());
        // Single variable (even empty) must be refused, never silently fall back to real providers.
        for empty_or_set in ["", "/tmp/s.json"] {
            assert!(
                TestDoubleConfig::from_env(|name| {
                    (name == TEST_SECRETS_VAR).then(|| OsString::from(empty_or_set))
                })
                .is_err(),
                "secrets={empty_or_set:?} alone must fail"
            );
            assert!(
                TestDoubleConfig::from_env(|name| {
                    (name == TEST_ENDPOINTS_VAR).then(|| OsString::from(empty_or_set))
                })
                .is_err(),
                "endpoints={empty_or_set:?} alone must fail"
            );
        }
        // Both present but one empty must also fail.
        assert!(
            TestDoubleConfig::from_env(|name| match name {
                TEST_SECRETS_VAR => Some(OsString::from("")),
                TEST_ENDPOINTS_VAR => Some(OsString::from("/tmp/e.json")),
                _ => None,
            })
            .is_err()
        );
        assert!(
            TestDoubleConfig::from_env(|name| match name {
                TEST_SECRETS_VAR => Some(OsString::from("/tmp/s.json")),
                TEST_ENDPOINTS_VAR => Some(OsString::from("")),
                _ => None,
            })
            .is_err()
        );
    }

    #[test]
    fn file_secrets_does_not_clobber_partial_named_store_or_sibling() {
        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join("creds.partial");
        let sibling = dir.path().join("other.partial");
        std::fs::write(&sibling, "keep-me").unwrap();
        let secrets = FileSecrets::new(&store_path);
        secrets.set("icloud:a@example.com", "pw1").unwrap();
        secrets.set("icloud:b@example.com", "pw2").unwrap();
        assert_eq!(
            secrets.get("icloud:a@example.com").unwrap(),
            Some("pw1".to_string())
        );
        assert_eq!(
            secrets.get("icloud:b@example.com").unwrap(),
            Some("pw2".to_string())
        );
        assert_eq!(std::fs::read_to_string(&sibling).unwrap(), "keep-me");
    }

    #[tokio::test]
    async fn refusing_poster_always_fails_without_network() {
        let outcome = RefusingPoster
            .post_one_click("https://lists.example.com/u/1")
            .await;
        assert!(matches!(outcome, UnsubscribeOutcome::Failed(_)));
    }

    #[test]
    fn from_home_reads_valid_fixture_and_env_takes_precedence() {
        let dir = tempfile::tempdir().unwrap();
        let home = Home::at(dir.path().join("home"));
        std::fs::create_dir_all(home.root()).unwrap();

        // Missing fixture file returns Ok(None).
        assert!(TestDoubleConfig::from_home(&home).unwrap().is_none());
        assert!(
            TestDoubleConfig::from_env_or_home(|_| None, Some(&home))
                .unwrap()
                .is_none()
        );

        let endpoints_path = dir.path().join("endpoints.json");
        let secrets_path = dir.path().join("secrets.json");
        std::fs::write(
            &endpoints_path,
            r#"{"imap":{"host":"127.0.0.1","port":1430},"smtp":{"host":"127.0.0.1","port":2525}}"#,
        )
        .unwrap();
        let fixture = serde_json::json!({
            "endpoints": endpoints_path,
            "secrets": secrets_path,
        });
        std::fs::write(
            home.root().join(TEST_DOUBLES_FILE),
            serde_json::to_vec(&fixture).unwrap(),
        )
        .unwrap();

        let loaded = TestDoubleConfig::from_env_or_home(|_| None, Some(&home))
            .unwrap()
            .expect("fixture should load");
        assert_eq!(loaded.endpoints.imap.port(), 1430);
        assert_eq!(loaded.endpoints.smtp.unwrap().port(), 2525);
        assert_eq!(loaded.secrets.path(), secrets_path.as_path());

        // Environment variables take precedence over the home fixture.
        let env_endpoints = dir.path().join("env-endpoints.json");
        let env_secrets = dir.path().join("env-secrets.json");
        std::fs::write(
            &env_endpoints,
            r#"{"imap":{"host":"127.0.0.1","port":1993}}"#,
        )
        .unwrap();
        let from_env = TestDoubleConfig::from_env_or_home(
            |name| match name {
                TEST_ENDPOINTS_VAR => Some(env_endpoints.as_os_str().to_os_string()),
                TEST_SECRETS_VAR => Some(env_secrets.as_os_str().to_os_string()),
                _ => None,
            },
            Some(&home),
        )
        .unwrap()
        .expect("env config should win");
        assert_eq!(from_env.endpoints.imap.port(), 1993);

        // Half-set env vars still fail closed even when the home fixture exists.
        assert!(
            TestDoubleConfig::from_env_or_home(
                |name| (name == TEST_ENDPOINTS_VAR)
                    .then(|| env_endpoints.as_os_str().to_os_string()),
                Some(&home),
            )
            .is_err()
        );
    }

    #[test]
    fn from_home_refuses_relative_paths_unknown_fields_non_loopback_and_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let home = Home::at(dir.path().join("home"));
        std::fs::create_dir_all(home.root()).unwrap();
        let fixture_path = home.root().join(TEST_DOUBLES_FILE);

        let endpoints_path = dir.path().join("endpoints.json");
        let secrets_path = dir.path().join("secrets.json");
        std::fs::write(
            &endpoints_path,
            r#"{"imap":{"host":"127.0.0.1","port":1430}}"#,
        )
        .unwrap();

        // Relative path refused.
        std::fs::write(
            &fixture_path,
            r#"{"endpoints":"endpoints.json","secrets":"secrets.json"}"#,
        )
        .unwrap();
        assert!(TestDoubleConfig::from_home(&home).is_err());

        // Unknown field refused.
        std::fs::write(
            &fixture_path,
            serde_json::to_vec(&serde_json::json!({
                "endpoints": endpoints_path,
                "secrets": secrets_path,
                "extra": true,
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(TestDoubleConfig::from_home(&home).is_err());

        // Non-loopback endpoint in referenced file refused.
        let bad_endpoints = dir.path().join("bad-endpoints.json");
        std::fs::write(
            &bad_endpoints,
            r#"{"imap":{"host":"imap.mail.me.com","port":993}}"#,
        )
        .unwrap();
        std::fs::write(
            &fixture_path,
            serde_json::to_vec(&serde_json::json!({
                "endpoints": bad_endpoints,
                "secrets": secrets_path,
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(TestDoubleConfig::from_home(&home).is_err());

        // Oversized valid fixture file refused (would parse as valid JSON without the cap).
        let big_fixture = format!(
            "{}{}",
            serde_json::to_string(&serde_json::json!({
                "endpoints": endpoints_path,
                "secrets": secrets_path,
            }))
            .unwrap(),
            " ".repeat(MAX_FIXTURE_BYTES)
        );
        assert!(big_fixture.len() > MAX_FIXTURE_BYTES);
        std::fs::write(&fixture_path, &big_fixture).unwrap();
        assert!(TestDoubleConfig::from_home(&home).is_err());

        // Directory at `<home>/test-doubles.json` refused.
        std::fs::remove_file(&fixture_path).unwrap();
        std::fs::create_dir(&fixture_path).unwrap();
        assert!(TestDoubleConfig::from_home(&home).is_err());
        std::fs::remove_dir(&fixture_path).unwrap();

        // Oversized valid referenced endpoints file refused (valid JSON padded past the cap).
        let big_endpoints = dir.path().join("big-endpoints.json");
        let big_endpoints_json = format!(
            r#"{{"imap":{{"host":"127.0.0.1","port":1430}}}}{}"#,
            " ".repeat(MAX_FIXTURE_BYTES)
        );
        assert!(big_endpoints_json.len() > MAX_FIXTURE_BYTES);
        std::fs::write(&big_endpoints, &big_endpoints_json).unwrap();
        assert!(TestEndpoints::load(&big_endpoints).is_err());

        // Directory referenced as endpoints or secrets refused.
        let endpoints_dir = dir.path().join("endpoints-dir");
        std::fs::create_dir(&endpoints_dir).unwrap();
        assert!(TestEndpoints::load(&endpoints_dir).is_err());
        std::fs::write(
            &fixture_path,
            serde_json::to_vec(&serde_json::json!({
                "endpoints": endpoints_dir,
                "secrets": secrets_path,
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(TestDoubleConfig::from_home(&home).is_err());
        std::fs::remove_file(&fixture_path).unwrap();

        let secrets_dir = dir.path().join("secrets-dir");
        std::fs::create_dir(&secrets_dir).unwrap();
        assert!(matches!(
            FileSecrets::new(&secrets_dir).get("icloud:a@example.com"),
            Err(SecretsError::Refused)
        ));

        // Oversized valid secrets file refused on read, and `set` refuses writing past the cap
        // without clobbering existing readable secrets.
        let big_secrets = dir.path().join("big-secrets.json");
        let big_secrets_json = format!(
            r#"{{"icloud:a@example.com":"{}"}}"#,
            "x".repeat(MAX_SECRETS_BYTES)
        );
        assert!(big_secrets_json.len() > MAX_SECRETS_BYTES);
        std::fs::write(&big_secrets, &big_secrets_json).unwrap();
        assert!(matches!(
            FileSecrets::new(&big_secrets).get("icloud:a@example.com"),
            Err(SecretsError::Refused)
        ));

        let capped_secrets_path = dir.path().join("capped-secrets.json");
        let capped_secrets = FileSecrets::new(&capped_secrets_path);
        capped_secrets.set("icloud:keep@example.com", "pw").unwrap();
        let oversized_value = "y".repeat(MAX_SECRETS_BYTES);
        assert!(matches!(
            capped_secrets.set("icloud:too-big@example.com", &oversized_value),
            Err(SecretsError::Refused)
        ));
        assert_eq!(
            capped_secrets.get("icloud:keep@example.com").unwrap(),
            Some("pw".to_string())
        );

        // Symlink fixture, symlinked endpoints, and symlinked secrets refused on Unix.
        #[cfg(unix)]
        {
            let target = dir.path().join("target.json");
            std::fs::write(
                &target,
                serde_json::to_vec(&serde_json::json!({
                    "endpoints": endpoints_path,
                    "secrets": secrets_path,
                }))
                .unwrap(),
            )
            .unwrap();
            std::os::unix::fs::symlink(&target, &fixture_path).unwrap();
            assert!(TestDoubleConfig::from_home(&home).is_err());

            // Symlinked endpoints referenced from a regular fixture file.
            std::fs::remove_file(&fixture_path).unwrap();
            let linked_endpoints = dir.path().join("linked-endpoints.json");
            std::os::unix::fs::symlink(&endpoints_path, &linked_endpoints).unwrap();
            std::fs::write(
                &fixture_path,
                serde_json::to_vec(&serde_json::json!({
                    "endpoints": linked_endpoints,
                    "secrets": secrets_path,
                }))
                .unwrap(),
            )
            .unwrap();
            assert!(TestDoubleConfig::from_home(&home).is_err());

            // Symlinked secrets file refused on read.
            let real_secrets = dir.path().join("real-secrets.json");
            std::fs::write(&real_secrets, r#"{"icloud:a@example.com":"pw"}"#).unwrap();
            let linked_secrets = dir.path().join("linked-secrets.json");
            std::os::unix::fs::symlink(&real_secrets, &linked_secrets).unwrap();
            assert!(matches!(
                FileSecrets::new(&linked_secrets).get("icloud:a@example.com"),
                Err(SecretsError::Refused)
            ));
        }
    }
}
