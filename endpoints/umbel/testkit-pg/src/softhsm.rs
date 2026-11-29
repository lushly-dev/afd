//! Throwaway SoftHSM PKCS#11 token lifecycle: binary and module discovery, isolated
//! `softhsm2.conf`, `softhsm2-util --init-token`, and temporary directory cleanup on drop.

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;

use crate::{Error, find_on_path, random_hex, set_owner_only_dir, write_file};

const ENV_SOFTHSM2_UTIL: &str = "UMBEL_SOFTHSM2_UTIL";
const ENV_SOFTHSM2_MODULE: &str = "UMBEL_SOFTHSM2_MODULE";
/// Maximum PKCS#11 token label length (`CK_TOKEN_INFO.label`, matching `src/workspace/backends.rs`).
const MAX_TOKEN_LABEL: usize = 32;

const MODULE_SEARCH_PATHS: &[&str] = &[
    "/usr/lib/softhsm/libsofthsm2.so",
    "/usr/lib/x86_64-linux-gnu/softhsm/libsofthsm2.so",
    "/usr/lib/aarch64-linux-gnu/softhsm/libsofthsm2.so",
    "/usr/lib64/pkcs11/libsofthsm2.so",
    "/opt/homebrew/lib/softhsm/libsofthsm2.so",
    "/opt/homebrew/lib/softhsm/libsofthsm2.dylib",
    "/usr/local/lib/softhsm/libsofthsm2.so",
    "/usr/local/lib/softhsm/libsofthsm2.dylib",
];

/// Resolved SoftHSM CLI binary (`softhsm2-util`) and PKCS#11 shared library (`libsofthsm2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SoftHsmBinaries {
    util: PathBuf,
    module: PathBuf,
}

impl SoftHsmBinaries {
    /// Discover `softhsm2-util` (from `UMBEL_SOFTHSM2_UTIL` or `PATH`) and `libsofthsm2` (from
    /// `UMBEL_SOFTHSM2_MODULE`, relative to `softhsm2-util`'s prefix, or standard system paths).
    ///
    /// # Errors
    /// Fails closed (never skips) if either `softhsm2-util` or the PKCS#11 library is missing.
    pub fn discover() -> Result<Self, Error> {
        let util = discover_util()?;
        let module = discover_module(&util)?;
        Ok(Self { util, module })
    }

    /// Construct from explicit `softhsm2-util` and PKCS#11 library paths after checking both exist.
    ///
    /// # Errors
    /// Fails closed if either file does not exist.
    pub fn from_paths(util: PathBuf, module: PathBuf) -> Result<Self, Error> {
        if !util.is_file() {
            return Err(Error::new(format!(
                "missing softhsm2-util at {}; install SoftHSM 2 (see SETUP.md)",
                util.display()
            )));
        }
        if !module.is_file() {
            return Err(Error::new(format!(
                "missing SoftHSM PKCS#11 module at {}; install SoftHSM 2 (see SETUP.md)",
                module.display()
            )));
        }
        Ok(Self { util, module })
    }

    /// Path to `softhsm2-util`.
    pub fn util(&self) -> &Path {
        &self.util
    }

    /// Path to the PKCS#11 module (`libsofthsm2.so` or `libsofthsm2.dylib`).
    pub fn module(&self) -> &Path {
        &self.module
    }
}

fn discover_util() -> Result<PathBuf, Error> {
    if let Some(explicit) = std::env::var_os(ENV_SOFTHSM2_UTIL)
        && !explicit.is_empty()
    {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Ok(path);
        }
        return Err(Error::new(format!(
            "missing softhsm2-util at {} ({ENV_SOFTHSM2_UTIL}); install SoftHSM 2 (see SETUP.md)",
            path.display()
        )));
    }
    find_on_path("softhsm2-util").ok_or_else(|| {
        Error::new(format!(
            "missing `softhsm2-util` on PATH (and {ENV_SOFTHSM2_UTIL} is not set); install SoftHSM 2 (see SETUP.md)"
        ))
    })
}

fn discover_module(util: &Path) -> Result<PathBuf, Error> {
    if let Some(explicit) = std::env::var_os(ENV_SOFTHSM2_MODULE)
        && !explicit.is_empty()
    {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Ok(path);
        }
        return Err(Error::new(format!(
            "missing SoftHSM PKCS#11 module at {} ({ENV_SOFTHSM2_MODULE}); install SoftHSM 2 (see SETUP.md)",
            path.display()
        )));
    }

    let mut candidates = Vec::new();
    // Resolve symlinks on `softhsm2-util` (e.g. Homebrew `/opt/homebrew/bin/softhsm2-util` ->
    // `../Cellar/softhsm/<ver>/bin/softhsm2-util`) so its prefix's `lib/softhsm/` is checked first.
    for util_path in [fs::canonicalize(util).ok(), Some(util.to_path_buf())]
        .into_iter()
        .flatten()
    {
        if let Some(prefix) = util_path.parent().and_then(Path::parent) {
            for rel in [
                "lib/softhsm/libsofthsm2.so",
                "lib/softhsm/libsofthsm2.dylib",
                "lib64/softhsm/libsofthsm2.so",
                "lib64/pkcs11/libsofthsm2.so",
            ] {
                candidates.push(prefix.join(rel));
            }
        }
    }
    for standard in MODULE_SEARCH_PATHS {
        candidates.push(PathBuf::from(standard));
    }

    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.clone());
        }
    }

    Err(Error::new(format!(
        "cannot find libsofthsm2 shared library (set {ENV_SOFTHSM2_MODULE} or install SoftHSM 2; checked {})",
        candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    )))
}

/// An initialised throwaway SoftHSM PKCS#11 token in its own temporary directory. Dropping it
/// removes the token store, `softhsm2.conf` and PIN file.
pub struct SoftHsmToken {
    binaries: SoftHsmBinaries,
    label: String,
    user_pin: String,
    so_pin: String,
    config_path: PathBuf,
    token_dir: PathBuf,
    pin_file: PathBuf,
    _dir: TempDir,
}

impl fmt::Debug for SoftHsmToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SoftHsmToken")
            .field("label", &self.label)
            .field("module", &self.binaries.module)
            .field("config_path", &self.config_path)
            .finish_non_exhaustive()
    }
}

impl SoftHsmToken {
    /// Initialise a fresh SoftHSM token with a random `umbel-test-<hex>` label.
    ///
    /// # Errors
    /// Fails closed if `softhsm2-util` or `libsofthsm2` is missing, or token initialisation fails.
    pub fn new() -> Result<Self, Error> {
        let label = format!("umbel-test-{}", random_hex(6)?);
        Self::with_label(label)
    }

    /// Initialise a fresh SoftHSM token with an explicit `label` (1 to 32 visible ASCII chars).
    ///
    /// # Errors
    /// Returns an error if `label` is invalid, binaries are missing, or `softhsm2-util` fails.
    pub fn with_label(label: impl Into<String>) -> Result<Self, Error> {
        let binaries = SoftHsmBinaries::discover()?;
        Self::with_binaries_and_label(binaries, label)
    }

    /// Initialise a fresh SoftHSM token with explicit `binaries` and `label`.
    ///
    /// # Errors
    /// Returns an error if `label` is invalid or `softhsm2-util` fails.
    pub fn with_binaries_and_label(
        binaries: SoftHsmBinaries,
        label: impl Into<String>,
    ) -> Result<Self, Error> {
        let label = label.into();
        validate_label(&label)?;

        let dir = tempfile::Builder::new()
            .prefix("ush-")
            .tempdir()
            .map_err(|error| Error::new(format!("cannot create SoftHSM temp dir: {error}")))?;
        set_owner_only_dir(dir.path())?;

        let token_dir = dir.path().join("tokens");
        fs::create_dir(&token_dir).map_err(|error| {
            Error::new(format!("cannot create {}: {error}", token_dir.display()))
        })?;
        set_owner_only_dir(&token_dir)?;

        let config_path = dir.path().join("softhsm2.conf");
        let conf_text = format!(
            "directories.tokendir = {}\nobjectstore.backend = file\nlog.level = ERROR\n",
            token_dir.display()
        );
        write_file(&config_path, conf_text.as_bytes(), false)?;

        let so_pin = random_hex(12)?;
        let user_pin = random_hex(12)?;
        let pin_file = dir.path().join("pin");
        write_file(&pin_file, user_pin.as_bytes(), true)?;

        let output = Command::new(binaries.util())
            .arg("--module")
            .arg(binaries.module())
            .args([
                "--init-token",
                "--free",
                "--label",
                &label,
                "--so-pin",
                &so_pin,
                "--pin",
                &user_pin,
            ])
            .env("SOFTHSM2_CONF", &config_path)
            .output()
            .map_err(|error| Error::new(format!("cannot run softhsm2-util: {error}")))?;
        if !output.status.success() {
            let detail = join_output(&output.stdout, &output.stderr);
            return Err(Error::new(format!(
                "softhsm2-util --init-token failed ({}): {detail}",
                output.status,
            )));
        }

        Ok(Self {
            binaries,
            label,
            user_pin,
            so_pin,
            config_path,
            token_dir,
            pin_file,
            _dir: dir,
        })
    }

    /// PKCS#11 module library path (`keyring.key_service.module`).
    pub fn module_path(&self) -> &Path {
        self.binaries.module()
    }

    /// Isolated `softhsm2.conf` path (set `SOFTHSM2_CONF` to this when loading the module).
    pub fn config_path(&self) -> &Path {
        &self.config_path
    }

    /// Directory holding this token's SoftHSM files.
    pub fn token_dir(&self) -> &Path {
        &self.token_dir
    }

    /// Token label (`keyring.key_service.token_label`).
    pub fn label(&self) -> &str {
        &self.label
    }

    /// User PIN for PKCS#11 sessions.
    pub fn user_pin(&self) -> &str {
        &self.user_pin
    }

    /// Owner-only file (`0600` on Unix) containing the user PIN (`keyring.key_service.pin_file`).
    pub fn pin_file(&self) -> &Path {
        &self.pin_file
    }

    /// Security-officer PIN used during token initialisation.
    pub fn so_pin(&self) -> &str {
        &self.so_pin
    }

    /// Run `softhsm2-util --show-slots` against this token's `SOFTHSM2_CONF` and PKCS#11 module
    /// and return stdout.
    ///
    /// # Errors
    /// Returns an error if `softhsm2-util` fails.
    pub fn show_slots(&self) -> Result<String, Error> {
        let output = Command::new(self.binaries.util())
            .arg("--module")
            .arg(self.binaries.module())
            .arg("--show-slots")
            .env("SOFTHSM2_CONF", &self.config_path)
            .output()
            .map_err(|error| Error::new(format!("cannot run softhsm2-util: {error}")))?;
        if !output.status.success() {
            let detail = join_output(&output.stdout, &output.stderr);
            return Err(Error::new(format!(
                "softhsm2-util --show-slots failed ({}): {detail}",
                output.status,
            )));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

fn join_output(stdout: &[u8], stderr: &[u8]) -> String {
    [stdout, stderr]
        .into_iter()
        .map(|raw| String::from_utf8_lossy(raw).trim().to_owned())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("; ")
}

fn validate_label(label: &str) -> Result<(), Error> {
    if label.is_empty()
        || label.len() > MAX_TOKEN_LABEL
        || !label.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(Error::new(format!(
            "token label `{label}` must be 1 to {MAX_TOKEN_LABEL} visible ASCII characters"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_token_labels() {
        assert!(validate_label("umbel-test-0123456789ab").is_ok());
        assert!(validate_label("").is_err());
        assert!(validate_label(&"a".repeat(33)).is_err());
        assert!(validate_label("has space").is_err());
    }
}
