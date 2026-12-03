//! PostgreSQL keyring-backed [`KeyStore`] (phase 6 specification, sections 3.1 and 5.5).
//!
//! Host symmetric keys (`approval`, `confirmation`, `limits`, `cursor`, `person`, `relay`) live
//! as `host:<name>` long-lived keyring entries under the root key, created race-safely once via
//! `INSERT ... ON CONFLICT DO NOTHING` and read back so every racing process or server instance
//! receives identical key bytes.

use std::sync::Arc;

use umbel_store::state::{KEY_BYTES, KeyStore, StateError, StateResult, TOKEN_CHARS};

use crate::keyring::{Keyring, MAX_EXTENDED_LONG_LIVED_BYTES, host_key_name};
use crate::seal::encode_hex;

use super::{PgStateContext, map_store_to_state};

const STORE: &str = "keys";
const MAX_NAME_CHARS: usize = 32;

/// Keyring-backed [`KeyStore`] for shared deployments.
#[derive(Debug, Clone)]
pub struct PgKeyStore {
    keyring: Arc<Keyring>,
    namespace: Option<String>,
    state_ctx: Option<PgStateContext>,
}

impl PgKeyStore {
    /// Construct a [`PgKeyStore`] backed by `keyring` using production `host:<name>` entries.
    #[must_use]
    pub fn new(keyring: Arc<Keyring>) -> Self {
        Self {
            keyring,
            namespace: None,
            state_ctx: None,
        }
    }

    /// Construct a [`PgKeyStore`] bound to a production [`PgStateContext`] so fenced state-move
    /// imports (`import_key_for_move`) verify `umbel_keyring.state_binding` inside the keyring
    /// insert transaction (using the pinned [`crate::keyring::StateAuthorityProof`] when available;
    /// Astra B5).
    #[must_use]
    pub fn with_state_context(ctx: PgStateContext) -> Self {
        Self {
            keyring: Arc::clone(ctx.keyring()),
            namespace: ctx.key_namespace().map(str::to_owned),
            state_ctx: Some(ctx),
        }
    }

    /// Construct a namespaced [`PgKeyStore`] for isolated conformance / `store-certify` scratch
    /// runs so scratch test keys (`certify:<ns>:host:<name>`) never collide across cases or
    /// pollute production `host:*` entries.
    #[must_use]
    pub fn with_namespace(keyring: Arc<Keyring>, namespace: impl Into<String>) -> Self {
        Self {
            keyring,
            namespace: Some(namespace.into()),
            state_ctx: None,
        }
    }

    fn key_entry(&self, name: &str) -> String {
        match &self.namespace {
            Some(ns) => format!("certify:{ns}:{}", host_key_name(name)),
            None => host_key_name(name),
        }
    }

    fn token_entry(&self, name: &str) -> String {
        match &self.namespace {
            Some(ns) => format!("certify:{ns}:host-token:{name}"),
            None => format!("host-token:{name}"),
        }
    }

    /// Import an existing host key (`>= KEY_BYTES`, up to [`MAX_EXTENDED_LONG_LIVED_BYTES`];
    /// `store-move --state`, section 6.4) into `host:<name>` under the keyring's root key,
    /// preserving keys longer than 32 bytes byte-for-byte in a single atomic keyring
    /// transaction/lock.
    ///
    /// # Errors
    /// [`StateError::Invalid`] if `name` is invalid or `bytes.len() < KEY_BYTES` or
    /// `> MAX_EXTENDED_LONG_LIVED_BYTES`; [`StateError::Conflict`] if different bytes already
    /// exist under `name`; storage errors.
    pub fn import_key(&self, name: &str, bytes: &[u8]) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        valid_name(name)?;
        if bytes.len() < KEY_BYTES || bytes.len() > MAX_EXTENDED_LONG_LIVED_BYTES {
            return Err(StateError::invalid(format!(
                "host key `{name}` must be between {KEY_BYTES} and {MAX_EXTENDED_LONG_LIVED_BYTES} bytes (got {})",
                bytes.len()
            )));
        }
        let base = self.key_entry(name);
        self.keyring
            .import_extended_long_lived_key(&base, bytes)
            .map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import an existing host key while verifying `(move_id, attempt_token)` still holds the
    /// active unsealed keyring reservation and authoritative `@state` binding inside the same
    /// root-locked transaction (Astra B1 + B2 + pinned proof).
    ///
    /// # Errors
    /// [`StateError::Conflict`] if `(move_id, attempt_token)` no longer holds the keyring
    /// reservation or different bytes already exist under `name`; [`StateError::Invalid`] or
    /// storage errors.
    pub fn import_key_for_move(
        &self,
        name: &str,
        bytes: &[u8],
        move_id: &str,
        attempt_token: &str,
    ) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        valid_name(name)?;
        if bytes.len() < KEY_BYTES || bytes.len() > MAX_EXTENDED_LONG_LIVED_BYTES {
            return Err(StateError::invalid(format!(
                "host key `{name}` must be between {KEY_BYTES} and {MAX_EXTENDED_LONG_LIVED_BYTES} bytes (got {})",
                bytes.len()
            )));
        }
        let base = self.key_entry(name);
        let authority = match self.state_ctx.as_ref() {
            Some(ctx) => {
                if let Some(pinned_proof) = ctx.pinned_authority_proof() {
                    Some(pinned_proof.clone())
                } else {
                    Some(
                        super::authority::verify_authority_fence_readonly_impl(ctx)
                            .map_err(|e| map_store_to_state(STORE, e))?,
                    )
                }
            }
            None => None,
        };
        self.keyring
            .import_extended_long_lived_for_move_bound(
                &base,
                bytes,
                move_id,
                attempt_token,
                authority.as_ref(),
            )
            .map_err(|e| map_store_to_state(STORE, e))
    }

    /// Return `true` if the keyring already holds a `sealed:<move_id>` or `cleaning:<move_id>`
    /// reservation (forward-only recovery after a pre-receipt crash where host keys are already
    /// frozen and verified).
    ///
    /// # Errors
    /// Storage errors from the keyring backend.
    pub fn is_move_sealed(&self, move_id: &str) -> StateResult<bool> {
        let sealed = format!("sealed:{move_id}");
        let cleaning = format!("cleaning:{move_id}");
        let active = self
            .keyring
            .active_host_key_move()
            .map_err(|e| map_store_to_state(STORE, e))?;
        Ok(active.as_deref() == Some(sealed.as_str())
            || active.as_deref() == Some(cleaning.as_str()))
    }
}

fn valid_name(name: &str) -> StateResult<()> {
    let mut chars = name.chars();
    let ok = chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && name.len() <= MAX_NAME_CHARS
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if ok {
        Ok(())
    } else {
        Err(StateError::invalid(format!(
            "`{name}` is not a key name: use 1 to {MAX_NAME_CHARS} characters of [a-z0-9-], beginning with a letter"
        )))
    }
}

impl KeyStore for PgKeyStore {
    fn ensure_key(&self, name: &str) -> StateResult<Vec<u8>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        valid_name(name)?;
        let base = self.key_entry(name);
        let key = self
            .keyring
            .extended_long_lived_key(&base)
            .map_err(|e| map_store_to_state(STORE, e))?;
        Ok((*key).clone())
    }

    fn read_key(&self, name: &str) -> StateResult<Option<Vec<u8>>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        valid_name(name)?;
        let base = self.key_entry(name);
        let key = self
            .keyring
            .load_extended_long_lived_key(&base)
            .map_err(|e| map_store_to_state(STORE, e))?;
        Ok(key.map(|k| (*k).clone()))
    }

    fn ensure_token(&self, name: &str) -> StateResult<String> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        valid_name(name)?;
        let key = self
            .keyring
            .long_lived_key(&self.token_entry(name))
            .map_err(|e| map_store_to_state(STORE, e))?;
        let token = encode_hex(&*key);
        debug_assert_eq!(token.len(), TOKEN_CHARS);
        Ok(token)
    }
}
