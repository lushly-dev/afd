//! Where an account's sign-in is kept: the operating system's keychain, never
//! the data directory (the specification's sections 3.1 and 13, M21).
//!
//! A credential never passes through a command. The command line reads it
//! from the terminal and writes it here itself; `mail-account-add` and sync
//! read it from here. On macOS sign-ins are in the user's login keychain,
//! under the service `loam-mail`; on Windows, in Credential Manager, as
//! generic credentials named `loam-mail/<provider>:<address>`, a capital
//! letter written as `^` and its small one. On other platforms there is no
//! keychain yet, and adding an account says so.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Mutex, PoisonError};

/// The keychain's service name for the engine's items.
pub const SERVICE: &str = "loam-mail";

/// What the person calls the place their sign-ins are kept.
pub const STORE: &str = if cfg!(windows) {
    "Windows Credential Manager"
} else {
    "the keychain"
};

/// What to do when it refuses.
pub const REFUSED_SUGGESTION: &str = if cfg!(windows) {
    "Run it at this computer, signed in to Windows as yourself and not over a remote shell, then try again."
} else {
    "Unlock the keychain, then try again."
};

/// Why the keychain refused. The words are the engine's own: never the
/// secret, and never the platform's text, which can quote an item's name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecretsError {
    /// This platform has no keychain the engine can use yet.
    Unsupported,
    /// The keychain refused: locked, access denied, or a secret too long for it.
    Refused,
}

impl fmt::Display for SecretsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unsupported => write!(f, "this platform has no keychain the engine can use yet"),
            Self::Refused => write!(f, "{STORE} refused"),
        }
    }
}

impl std::error::Error for SecretsError {}

/// The name an account's sign-in is kept under.
#[must_use]
pub fn account_key(provider: &str, address: &str) -> String {
    format!("{provider}:{address}")
}

/// A place to keep secrets by name.
pub trait Secrets: Send + Sync {
    /// The secret kept under `key`, if there is one.
    ///
    /// # Errors
    /// When the keychain cannot be used or refuses.
    fn get(&self, key: &str) -> Result<Option<String>, SecretsError>;

    /// Keeps `secret` under `key`, in place of any there.
    ///
    /// # Errors
    /// When the keychain cannot be used or refuses.
    fn set(&self, key: &str, secret: &str) -> Result<(), SecretsError>;

    /// Removes what is kept under `key`; nothing kept there is not an error.
    ///
    /// # Errors
    /// When the keychain cannot be used or refuses.
    fn delete(&self, key: &str) -> Result<(), SecretsError>;
}

/// The operating system's keychain.
#[derive(Debug, Default, Clone, Copy)]
pub struct Keychain;

#[cfg(target_os = "macos")]
impl Keychain {
    fn entry(key: &str) -> Result<keyring_core::Entry, SecretsError> {
        apple_native_keyring_store::keychain::Cred::build(
            apple_native_keyring_store::keychain::MacKeychainDomain::User,
            SERVICE,
            key,
        )
        .map_err(|_| SecretsError::Refused)
    }
}

#[cfg(target_os = "macos")]
impl Secrets for Keychain {
    fn get(&self, key: &str) -> Result<Option<String>, SecretsError> {
        match Self::entry(key)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(_) => Err(SecretsError::Refused),
        }
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretsError> {
        Self::entry(key)?
            .set_password(secret)
            .map_err(|_| SecretsError::Refused)
    }

    fn delete(&self, key: &str) -> Result<(), SecretsError> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(_) => Err(SecretsError::Refused),
        }
    }
}

/// The credential's name in Credential Manager. Windows compares names without
/// regard to case, and the store does not: a capital is written as `^` and its
/// small letter, so that addresses that differ in the case of an English letter
/// never share a sign-in.
#[cfg(windows)]
fn credential(key: &str) -> String {
    let mut name = format!("{SERVICE}/");
    for letter in key.chars() {
        if letter.is_ascii_uppercase() || letter == '^' {
            name.push('^');
        }
        name.push(letter.to_ascii_lowercase());
    }
    name
}

#[cfg(windows)]
impl Secrets for Keychain {
    fn get(&self, key: &str) -> Result<Option<String>, SecretsError> {
        loam_mail_windows::read_credential(&credential(key)).map_err(|_| SecretsError::Refused)
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretsError> {
        loam_mail_windows::write_credential(&credential(key), key, secret)
            .map_err(|_| SecretsError::Refused)
    }

    fn delete(&self, key: &str) -> Result<(), SecretsError> {
        loam_mail_windows::delete_credential(&credential(key)).map_err(|_| SecretsError::Refused)
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
impl Secrets for Keychain {
    fn get(&self, _key: &str) -> Result<Option<String>, SecretsError> {
        Err(SecretsError::Unsupported)
    }

    fn set(&self, _key: &str, _secret: &str) -> Result<(), SecretsError> {
        Err(SecretsError::Unsupported)
    }

    fn delete(&self, _key: &str) -> Result<(), SecretsError> {
        Err(SecretsError::Unsupported)
    }
}

/// Secrets kept in memory, for the tests.
#[derive(Default)]
pub struct InMemory {
    secrets: Mutex<HashMap<String, String>>,
}

impl fmt::Debug for InMemory {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never the secrets.
        f.debug_struct("InMemory").finish_non_exhaustive()
    }
}

impl Secrets for InMemory {
    fn get(&self, key: &str) -> Result<Option<String>, SecretsError> {
        Ok(self
            .secrets
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(key)
            .cloned())
    }

    fn set(&self, key: &str, secret: &str) -> Result<(), SecretsError> {
        self.secrets
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(key.to_string(), secret.to_string());
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), SecretsError> {
        self.secrets
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(key);
        Ok(())
    }
}

#[cfg(all(test, windows))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    /// Removes the test's sign-in even when the test fails.
    struct Removed<'a>(&'a str);

    impl Drop for Removed<'_> {
        fn drop(&mut self) {
            let _ = Keychain.delete(self.0);
        }
    }

    #[test]
    fn a_sign_in_is_kept_in_credential_manager() {
        let key = account_key("test", &format!("{}@example.com", std::process::id()));
        let _removed = Removed(&key);
        assert_eq!(Keychain.get(&key), Ok(None));
        Keychain.set(&key, "abcd-efgh").unwrap();
        assert_eq!(Keychain.get(&key), Ok(Some("abcd-efgh".to_string())));
        assert_eq!(
            loam_mail_windows::read_credential(&format!("loam-mail/{key}"))
                .unwrap()
                .as_deref(),
            Some("abcd-efgh"),
            "under the name the documentation gives"
        );
        Keychain.delete(&key).unwrap();
        assert_eq!(Keychain.get(&key), Ok(None));
    }
}
