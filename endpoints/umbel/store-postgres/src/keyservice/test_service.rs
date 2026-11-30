//! In-process test [`KeyService`] compiled only with the `testkit` feature (phase 6
//! specification, sections 2.1 and 4.7; D149).

use std::collections::HashMap;
use std::sync::RwLock;

use zeroize::Zeroizing;

use crate::keyservice::{
    Destroyed, KeyHandle, KeyService, KeyServiceDescriptor, KeyServiceError, KeyServiceKind,
    KeyState, now_ms,
};
use crate::seal::{KEY_BYTES, fill_random, open_raw, seal_raw};

struct TestKeyEntry {
    material: Option<Zeroizing<[u8; KEY_BYTES]>>,
    state: KeyState,
    extractable: bool,
}

/// In-process [`KeyService`] for `testkit` builds only.
///
/// Supports real key destruction (zeroizing and removing key material), simulated deletion delay
/// (`Destroying` state), unavailable injection, and extractable-key injection for negative tests.
#[derive(Default)]
pub struct TestKeyService {
    keys: RwLock<HashMap<String, TestKeyEntry>>,
    deletion_delay_days: u64,
    unavailable: RwLock<bool>,
}

impl std::fmt::Debug for TestKeyService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TestKeyService")
            .field("deletion_delay_days", &self.deletion_delay_days)
            .finish_non_exhaustive()
    }
}

impl TestKeyService {
    /// Create a fresh in-process test key service with immediate destruction (`deletion_delay_days = 0`).
    #[must_use]
    pub fn new() -> Self {
        Self::with_deletion_delay_days(0)
    }

    /// Create a fresh in-process test key service with a configured `deletion_delay_days`.
    #[must_use]
    pub fn with_deletion_delay_days(deletion_delay_days: u64) -> Self {
        Self {
            keys: RwLock::new(HashMap::new()),
            deletion_delay_days,
            unavailable: RwLock::new(false),
        }
    }

    /// Toggle simulated unavailability (`KeyServiceError::Unavailable` -> `KEYRING_UNAVAILABLE`).
    pub fn set_unavailable(&self, unavailable: bool) {
        let mut guard = self
            .unavailable
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = unavailable;
    }

    /// Insert a key flagged as extractable so callers can test refusal of extractable keys.
    ///
    /// # Errors
    /// [`KeyServiceError::Invalid`] if `label` is invalid.
    pub fn insert_extractable_key(&self, label: &str) -> Result<KeyHandle, KeyServiceError> {
        let handle = KeyHandle::parse(label)?;
        let mut material = Zeroizing::new([0u8; KEY_BYTES]);
        fill_random(&mut *material).map_err(|err| KeyServiceError::Unavailable(err.to_string()))?;
        let mut guard = self
            .keys
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.insert(
            handle.as_str().to_owned(),
            TestKeyEntry {
                material: Some(material),
                state: KeyState::Active,
                extractable: true,
            },
        );
        Ok(handle)
    }

    /// Advance any `Destroying` key to `Destroyed` and drop its material.
    pub fn finish_scheduled_destructions(&self) {
        let mut guard = self
            .keys
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for entry in guard.values_mut() {
            if entry.state == KeyState::Destroying {
                entry.material = None;
                entry.state = KeyState::Destroyed;
            }
        }
    }

    fn ensure_available(&self) -> Result<(), KeyServiceError> {
        let down = *self
            .unavailable
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if down {
            return Err(KeyServiceError::Unavailable(
                "test key service marked unavailable".to_owned(),
            ));
        }
        Ok(())
    }
}

impl KeyService for TestKeyService {
    fn descriptor(&self) -> KeyServiceDescriptor {
        KeyServiceDescriptor {
            kind: KeyServiceKind::Test,
            product: "umbel-test-keyservice".to_owned(),
            manufacturer: "umbel-testkit".to_owned(),
            deletion_delay_days: self.deletion_delay_days,
            is_software_token: true,
        }
    }

    fn create(&self, label: &str) -> Result<KeyHandle, KeyServiceError> {
        self.ensure_available()?;
        let handle = KeyHandle::parse(label)?;
        let mut guard = self
            .keys
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.contains_key(handle.as_str()) {
            return Err(KeyServiceError::Invalid(format!(
                "test key `{handle}` already exists"
            )));
        }
        let mut material = Zeroizing::new([0u8; KEY_BYTES]);
        fill_random(&mut *material).map_err(|err| KeyServiceError::Unavailable(err.to_string()))?;
        guard.insert(
            handle.as_str().to_owned(),
            TestKeyEntry {
                material: Some(material),
                state: KeyState::Active,
                extractable: false,
            },
        );
        Ok(handle)
    }

    fn wrap(
        &self,
        key: &KeyHandle,
        secret: &[u8; 32],
        aad: &[u8],
    ) -> Result<Vec<u8>, KeyServiceError> {
        self.ensure_available()?;
        let guard = self
            .keys
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let entry = guard
            .get(key.as_str())
            .ok_or_else(|| KeyServiceError::KeyDestroyed(format!("key `{key}` not found")))?;
        if entry.extractable {
            return Err(KeyServiceError::ExtractableKey(format!(
                "key `{key}` is marked extractable"
            )));
        }
        if entry.state != KeyState::Active {
            return Err(KeyServiceError::KeyDestroyed(format!(
                "key `{key}` is {:?}",
                entry.state
            )));
        }
        let material = entry
            .material
            .as_ref()
            .ok_or_else(|| KeyServiceError::KeyDestroyed(format!("key `{key}` destroyed")))?;
        seal_raw(material, secret, aad)
            .map_err(|err| KeyServiceError::CryptoFailed(err.to_string()))
    }

    fn unwrap(
        &self,
        key: &KeyHandle,
        wrapped: &[u8],
        aad: &[u8],
    ) -> Result<Zeroizing<[u8; 32]>, KeyServiceError> {
        self.ensure_available()?;
        let guard = self
            .keys
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let entry = guard
            .get(key.as_str())
            .ok_or_else(|| KeyServiceError::KeyDestroyed(format!("key `{key}` not found")))?;
        if entry.extractable {
            return Err(KeyServiceError::ExtractableKey(format!(
                "key `{key}` is marked extractable"
            )));
        }
        if entry.state != KeyState::Active {
            return Err(KeyServiceError::KeyDestroyed(format!(
                "key `{key}` is {:?}",
                entry.state
            )));
        }
        let material = entry
            .material
            .as_ref()
            .ok_or_else(|| KeyServiceError::KeyDestroyed(format!("key `{key}` destroyed")))?;
        let plain = Zeroizing::new(
            open_raw(material, wrapped, aad)
                .map_err(|err| KeyServiceError::CryptoFailed(err.to_string()))?,
        );
        if plain.len() != KEY_BYTES {
            return Err(KeyServiceError::CryptoFailed(format!(
                "unexpected unwrapped length {}",
                plain.len()
            )));
        }
        let mut out = Zeroizing::new([0u8; KEY_BYTES]);
        out.copy_from_slice(&plain);
        Ok(out)
    }

    fn destroy(&self, key: &KeyHandle) -> Result<Destroyed, KeyServiceError> {
        self.ensure_available()?;
        let mut guard = self
            .keys
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let resulting = match guard.get_mut(key.as_str()) {
            None => KeyState::Destroyed,
            Some(entry) => {
                if self.deletion_delay_days > 0
                    && matches!(entry.state, KeyState::Active | KeyState::Destroying)
                {
                    entry.state = KeyState::Destroying;
                    KeyState::Destroying
                } else {
                    entry.material = None;
                    entry.state = KeyState::Destroyed;
                    KeyState::Destroyed
                }
            }
        };
        Ok(Destroyed {
            state: resulting,
            destroyed_at_ms: now_ms(),
        })
    }

    fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError> {
        self.ensure_available()?;
        let guard = self
            .keys
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match guard.get(key.as_str()) {
            None => Ok(KeyState::Destroyed),
            Some(entry) => {
                if entry.extractable {
                    return Err(KeyServiceError::ExtractableKey(format!(
                        "key `{key}` is marked extractable"
                    )));
                }
                Ok(entry.state)
            }
        }
    }
}
