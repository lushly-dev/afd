//! In-process test [`KeyService`] compiled only with the `testkit` feature (phase 6
//! specification, sections 2.1 and 4.7; D149).

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use zeroize::Zeroizing;

use crate::clock::{MS_PER_DAY, PgClock, system_clock};
use crate::keyservice::{
    Destroyed, KeyHandle, KeyService, KeyServiceDescriptor, KeyServiceError, KeyServiceKind,
    KeyState,
};
use crate::seal::{KEY_BYTES, fill_random, open_raw, seal_raw};

struct TestKeyEntry {
    material: Option<Zeroizing<[u8; KEY_BYTES]>>,
    state: KeyState,
    extractable: bool,
    purge_at_ms: Option<i64>,
}

/// In-process [`KeyService`] for `testkit` builds only.
///
/// Supports real key destruction (zeroizing and removing key material), clock-driven or manual
/// simulated deletion delay (`Destroying` -> `Destroyed`), unavailable injection, and
/// extractable-key injection for negative tests.
pub struct TestKeyService {
    keys: RwLock<HashMap<String, TestKeyEntry>>,
    deletion_delay_days: u64,
    unavailable: RwLock<bool>,
    clock: Arc<dyn PgClock>,
}

impl Default for TestKeyService {
    fn default() -> Self {
        Self::new()
    }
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
        Self::with_clock_and_delay(system_clock(), deletion_delay_days)
    }

    /// Create a fresh in-process test key service driven by `clock` with `deletion_delay_days`.
    ///
    /// When `deletion_delay_days > 0`, [`KeyService::destroy`] transitions the key to
    /// [`KeyState::Destroying`] with a scheduled purge time of
    /// `clock.now_ms() + deletion_delay_days * 86_400_000`. Once `clock` advances to or past that
    /// instant, the key's material is zeroized and dropped and its state becomes
    /// [`KeyState::Destroyed`].
    #[must_use]
    pub fn with_clock_and_delay(clock: Arc<dyn PgClock>, deletion_delay_days: u64) -> Self {
        Self {
            keys: RwLock::new(HashMap::new()),
            deletion_delay_days,
            unavailable: RwLock::new(false),
            clock,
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
                purge_at_ms: None,
            },
        );
        Ok(handle)
    }

    /// Purge any `Destroying` key whose scheduled `purge_at_ms <= clock.now_ms()`, zeroizing and
    /// dropping its material and advancing it to [`KeyState::Destroyed`].
    pub fn purge_expired(&self) {
        let now = self.clock.now_ms();
        let mut guard = self
            .keys
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Self::purge_expired_locked(&mut guard, now);
    }

    /// Advance any `Destroying` key to `Destroyed` immediately and drop its material.
    pub fn finish_scheduled_destructions(&self) {
        let mut guard = self
            .keys
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for entry in guard.values_mut() {
            if entry.state == KeyState::Destroying {
                entry.material = None;
                entry.state = KeyState::Destroyed;
                entry.purge_at_ms = None;
            }
        }
    }

    /// Inspect whether key material is still retained inside the test key service (after running
    /// clock-based expiry). Returns `false` once purged/destroyed.
    #[must_use]
    pub fn has_key_material(&self, key: &KeyHandle) -> bool {
        self.purge_expired();
        let guard = self
            .keys
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard
            .get(key.as_str())
            .is_some_and(|entry| entry.material.is_some())
    }

    /// Simulate an operator cancelling a scheduled key deletion inside the KMS/HSM during
    /// `deletion_delay_days` (after running clock-based expiry).
    ///
    /// Returns `true` and transitions the key back to [`KeyState::Active`] ONLY if the key is
    /// still in [`KeyState::Destroying`] with retained material; returns `false` once the delay
    /// has elapsed and the material was permanently zeroized.
    #[must_use]
    pub fn cancel_scheduled_destruction(&self, key: &KeyHandle) -> bool {
        self.purge_expired();
        let mut guard = self
            .keys
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(entry) = guard.get_mut(key.as_str()) else {
            return false;
        };
        if entry.state == KeyState::Destroying && entry.material.is_some() {
            entry.state = KeyState::Active;
            entry.purge_at_ms = None;
            true
        } else {
            false
        }
    }

    fn purge_expired_locked(entries: &mut HashMap<String, TestKeyEntry>, now_ms: i64) {
        for entry in entries.values_mut() {
            if entry.state == KeyState::Destroying
                && entry.purge_at_ms.is_some_and(|at| now_ms >= at)
            {
                entry.material = None;
                entry.state = KeyState::Destroyed;
                entry.purge_at_ms = None;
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
                purge_at_ms: None,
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
        self.purge_expired();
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
        self.purge_expired();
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
        let now = self.clock.now_ms();
        let mut guard = self
            .keys
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Self::purge_expired_locked(&mut guard, now);
        let resulting = match guard.get_mut(key.as_str()) {
            None => KeyState::Destroyed,
            Some(entry) => match entry.state {
                KeyState::Active => {
                    if self.deletion_delay_days > 0 {
                        let delay_ms = i64::try_from(self.deletion_delay_days)
                            .unwrap_or(i64::MAX)
                            .saturating_mul(MS_PER_DAY);
                        entry.state = KeyState::Destroying;
                        entry.purge_at_ms = Some(now.saturating_add(delay_ms));
                        KeyState::Destroying
                    } else {
                        entry.material = None;
                        entry.state = KeyState::Destroyed;
                        entry.purge_at_ms = None;
                        KeyState::Destroyed
                    }
                }
                KeyState::Destroying => KeyState::Destroying,
                KeyState::Destroyed => KeyState::Destroyed,
            },
        };
        Ok(Destroyed {
            state: resulting,
            destroyed_at_ms: now,
        })
    }

    fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError> {
        self.ensure_available()?;
        self.purge_expired();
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

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use crate::clock::TestClock;
    use crate::keyservice::{KeyService, KeyState, TestKeyService};

    #[test]
    fn scheduled_destruction_purges_at_clock_deadline_and_can_be_cancelled_beforehand() {
        let clock = Arc::new(TestClock::new(1_700_000_000_000));
        let ks = TestKeyService::with_clock_and_delay(clock.clone(), 7);
        let h_purge = ks.create("kms:purge-test").expect("create purge key");
        let h_cancel = ks.create("kms:cancel-test").expect("create cancel key");

        let d1 = ks.destroy(&h_purge).expect("schedule purge");
        assert_eq!(d1.state, KeyState::Destroying);
        let d2 = ks.destroy(&h_cancel).expect("schedule cancel");
        assert_eq!(d2.state, KeyState::Destroying);

        // Before the 7-day delay elapses, both remain Destroying and one can be cancelled.
        clock.advance_days(6);
        assert_eq!(ks.state(&h_purge).expect("state"), KeyState::Destroying);
        assert!(ks.cancel_scheduled_destruction(&h_cancel));
        assert_eq!(ks.state(&h_cancel).expect("state"), KeyState::Active);

        // Once the delay elapses, the uncancelled key purges to Destroyed and cannot be cancelled.
        clock.advance_days(1);
        assert_eq!(ks.state(&h_purge).expect("state"), KeyState::Destroyed);
        assert!(!ks.cancel_scheduled_destruction(&h_purge));
        assert_eq!(ks.state(&h_cancel).expect("state"), KeyState::Active);
    }
}
