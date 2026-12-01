//! Keyring management: `postgres` (wrapped by a [`KeyService`]) and `files` (single-machine),
//! cluster-separation check via `pg_control_system()` under the runtime role, 30-second
//! generation-checked zeroizing cache, period keys and root-key rotation (phase 6 specification,
//! section 4.7; D138, D149).

pub mod cache;
pub mod files;
mod pg_migrate;
pub mod postgres;

use std::collections::HashSet;
use std::fmt;
#[cfg(feature = "testkit")]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use umbel_store::StoreError;
use zeroize::Zeroizing;

pub use cache::{DEFAULT_GENERATION_CHECK_INTERVAL, KeyringCache};
pub use files::FilesKeyring;
pub use pg_migrate::{KEYRING_SCHEMA, KEYRING_SCHEMA_VERSION, KEYRING_TABLES, migrate_keyring};
pub use postgres::PostgresKeyring;

use crate::connect::PgPool;
use crate::keyservice::KeyHandle;
use crate::seal::{EpochKey, KEY_BYTES, LookupKey, derive_space_lookup_key};

/// Standard long-lived keyring entry name for the schema naming key (section 4.3, 4.7).
pub const NAMING_KEY: &str = "naming";
/// Standard long-lived keyring entry name for the attestation MAC key (sections 2.3, 2.4, 4.7).
pub const ATTEST_KEY: &str = "attest";
/// Standard long-lived keyring entry name for the shared state lookup key (sections 4.7, 5.3).
pub const STATE_LOOKUP_KEY: &str = "state_lookup";
/// Previous shared state lookup key retained during root rotation until older rows expire (5.3).
pub const STATE_LOOKUP_PREV_KEY: &str = "state_lookup_prev";

/// Format a host-key name in the keyring (section 5.5).
#[must_use]
pub fn host_key_name(name: &str) -> String {
    format!("host:{name}")
}

/// Kind of keyring storage (`postgres` or `files`, section 2.1 and 4.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyringKind {
    /// Separate PostgreSQL cluster storing only keys wrapped by a [`crate::KeyService`].
    Postgres,
    /// Local files under `state/keys/keyring/` (`instances = "single"` only).
    Files,
}

/// Lifecycle state of an epoch entry in the keyring (section 4.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EpochState {
    /// Step 1: epoch key written and wrapped; not yet active on `head`.
    Created,
    /// Step 2: active on `head.current_epoch`.
    Current,
    /// Step 4: zero rows remain; kept through `recovery_days` before destruction.
    Retired,
}

impl EpochState {
    /// Wire value stored in PostgreSQL and files metadata.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Current => "current",
            Self::Retired => "retired",
        }
    }

    /// Parse from wire value.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on unrecognized state string.
    pub fn parse(s: &str) -> Result<Self, StoreError> {
        match s {
            "created" => Ok(Self::Created),
            "current" => Ok(Self::Current),
            "retired" => Ok(Self::Retired),
            other => Err(StoreError::Corrupt(format!(
                "unknown epoch state `{other}`"
            ))),
        }
    }
}

/// Metadata of one epoch stored in the keyring (never holds key bytes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpochEntryMeta {
    /// Epoch number (>= 1).
    pub epoch: u64,
    /// Period id whose period key wraps this epoch key (0 for `files` keyring).
    pub period_id: u64,
    /// Current lifecycle state.
    pub state: EpochState,
    /// Creation time in Unix epoch milliseconds.
    pub created_at: i64,
    /// Switch time in Unix epoch milliseconds, once `Current`.
    pub switched_at: Option<i64>,
    /// Retirement time in Unix epoch milliseconds, once `Retired`.
    pub retired_at: Option<i64>,
}

/// Summary of the keyring's root key and backup verification state (section 4.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootKeyInfo {
    /// Active root key handle in the key service (`None` for `files` keyring).
    pub handle: Option<KeyHandle>,
    /// When the current root key was created (for the 400-day `keyring.root_age` warning).
    pub created_at_ms: i64,
    /// Monotonic keyring generation counter.
    pub generation: u64,
    /// Last verified backup timestamp (`store-keyring-verify` / `keyring.backup`).
    pub last_verified_at_ms: Option<i64>,
}

/// Honest erasure-horizon statement for a space (section 4.7, D138, D149).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErasureHorizon {
    /// Keyring kind (`postgres` or `files`).
    pub keyring_kind: KeyringKind,
    /// Epoch rotation interval in hours (`1..=168`).
    pub rotate_hours: u64,
    /// Recovery window in days (`1..=90`, default 30).
    pub recovery_days: u64,
    /// Key-service deletion delay in days (`Some` for `postgres`, `None` for `files`).
    pub key_service_delay_days: Option<u64>,
    /// True for `files` keyrings, whose file-level copies Umbel cannot bound.
    pub unbounded_file_copies: bool,
}

impl fmt::Display for ErasureHorizon {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (self.keyring_kind, self.key_service_delay_days) {
            (KeyringKind::Postgres, Some(delay)) => write!(
                f,
                "up to {}h (one epoch) + {}d recovery window + {}d key-service deletion delay \
                 (excluding plaintext archives, the local index cache, and external copies)",
                self.rotate_hours, self.recovery_days, delay
            ),
            _ => write!(
                f,
                "up to {}h (one epoch) + {}d recovery window + life of any file-level copy of \
                 state/keys/ (unbounded by Umbel; excluding plaintext archives, the local index \
                 cache, and external copies)",
                self.rotate_hours, self.recovery_days
            ),
        }
    }
}

/// Result of verifying that a content PostgreSQL cluster and a keyring PostgreSQL cluster have
/// distinct `pg_control_system()` system identifiers (section 4.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyringSeparationReport {
    /// `system_identifier` of the content database cluster.
    pub content_system_id: String,
    /// `system_identifier` of the keyring database cluster.
    pub keyring_system_id: String,
}

/// Verify under the **runtime role** that the content cluster and keyring cluster have distinct
/// `pg_control_system().system_identifier` values (section 4.7, I7).
///
/// Fails closed if either cluster cannot read `pg_control_system()` (naming the `GRANT EXECUTE`
/// needed to restore it) or if the two clusters report equal identifiers.
///
/// # Errors
/// [`StoreError::Invalid`] if identifiers match or `pg_control_system()` is unreadable;
/// [`StoreError::Unavailable`] / [`StoreError::Busy`] on connection error.
pub fn check_keyring_separation(
    content_pool: &PgPool,
    keyring_pool: &PgPool,
) -> Result<KeyringSeparationReport, StoreError> {
    let content_info = content_pool
        .probe_server_info()
        .map_err(|err| annotate_control_system_err("content", content_pool.config().user(), err))?;
    let keyring_info = keyring_pool
        .probe_server_info()
        .map_err(|err| annotate_control_system_err("keyring", keyring_pool.config().user(), err))?;
    if content_info.system_identifier.trim().is_empty()
        || keyring_info.system_identifier.trim().is_empty()
    {
        return Err(StoreError::invalid(
            "pg_control_system() returned an empty system_identifier; \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO <runtime_role>`",
        ));
    }
    if content_info.system_identifier == keyring_info.system_identifier {
        return Err(StoreError::invalid(format!(
            "keyring cluster and content cluster share system_identifier `{}`: \
             the keyring must live on a separate PostgreSQL cluster (section 4.7)",
            content_info.system_identifier
        )));
    }
    Ok(KeyringSeparationReport {
        content_system_id: content_info.system_identifier,
        keyring_system_id: keyring_info.system_identifier,
    })
}

fn annotate_control_system_err(which: &str, role: &str, err: StoreError) -> StoreError {
    match err {
        StoreError::Invalid(msg) => StoreError::Invalid(format!(
            "{which} cluster cannot read pg_control_system() under runtime role `{role}` ({msg}); \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO \"{role}\"`"
        )),
        other => other,
    }
}

/// Period selection policy executed atomically under the backend's period lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeriodAllocation {
    /// Use this exact period id (must be absent or `active`).
    Exact(u64),
    /// Use `scheduled` if above all existing periods or currently `active`, otherwise reuse the
    /// highest `active` period or allocate `max_period_id + 1`.
    ActiveOrNext {
        /// Scheduled period bucket computed from wall clock and `rotate_hours`.
        scheduled: u64,
    },
    /// Allocate a brand-new period strictly above every existing period (`max_period_id + 1`)
    /// under the backend's period lock (`store-rekey --now`).
    FreshNext,
}

/// Storage backend behind [`Keyring`] (`PostgresKeyring` or `FilesKeyring`).
pub trait KeyringBackend: Send + Sync {
    /// Keyring kind (`Postgres` or `Files`).
    fn kind(&self) -> KeyringKind;

    /// Key service deletion delay in days (`Some` for `Postgres`, `None` for `Files`).
    fn key_service_delay_days(&self) -> Option<u64>;

    /// Current monotonic generation counter.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn generation(&self) -> Result<u64, StoreError>;

    /// Root-key metadata and backup verification timestamp.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn root_key_info(&self) -> Result<RootKeyInfo, StoreError>;

    /// Ensure an epoch key exists for `(backend_id, schema_name, epoch)` wrapped under
    /// `period_id` (state `Created` if newly inserted), returning the unwrapped [`EpochKey`].
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Invalid`] / [`StoreError::Corrupt`] /
    /// [`StoreError::Io`].
    fn ensure_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        period_id: u64,
    ) -> Result<EpochKey, StoreError>;

    /// Load and unwrap an existing epoch key. Returns [`StoreError::EpochMissing`] if absent or
    /// if its period key has been destroyed in the key service.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Corrupt`].
    fn load_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError>;

    /// Mark an existing epoch entry `Current` (rotation step 2).
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn mark_epoch_current(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError>;

    /// Mark an existing epoch entry `Retired` (rotation step 4).
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn mark_epoch_retired(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError>;

    /// Permanently delete `(backend_id, schema_name, epoch)`, bump `generation`, and destroy its
    /// period key in the key service once no remaining epoch key references that period.
    ///
    /// Returns the new generation counter.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError>;

    /// Finish any period-key or file-key destructions left in `destroying` state by a crashed
    /// process.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn resume_pending_destructions(&self) -> Result<usize, StoreError>;

    /// If `(backend_id, schema_name, epoch)` is currently recorded in an in-flight `destroying`
    /// state in this backend (e.g. a crashed `FilesKeyring` destruction before unlink), finish
    /// wiping and unlinking it and return `Ok(true)`; otherwise return `Ok(false)`.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn finish_pending_epoch_destruction(
        &self,
        _backend_id: &str,
        _schema_name: &str,
        _epoch: u64,
    ) -> Result<bool, StoreError> {
        Ok(false)
    }

    /// List all non-destroyed epoch metadata entries for `(backend_id, schema_name)`, ordered by
    /// ascending `epoch`.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn list_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<Vec<EpochEntryMeta>, StoreError>;

    /// Return the set of all `(backend_id, schema_name, epoch)` currently kept in the keyring
    /// (used by [`KeyringCache`] to drop evicted keys on generation change).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError>;

    /// Highest period id allocated for `backend_id` (`0` if none).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn max_period_id(&self, backend_id: &str) -> Result<u64, StoreError>;

    /// Atomically select a period according to `allocation` under the backend's period lock and
    /// ensure the epoch key for `(backend_id, schema_name, epoch)` exists under that period,
    /// returning `(epoch_key, chosen_period_id)`.
    ///
    /// Never reuses a period that is `destroying` or `destroyed`, and cannot race with a
    /// concurrent space destroying the chosen period or allocating another fresh period.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Invalid`] / [`StoreError::Corrupt`] /
    /// [`StoreError::Io`].
    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError>;

    /// Get or race-safely create a 32-byte long-lived key (`naming`, `attest`, `state_lookup`,
    /// `host:<name>`).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Invalid`] / [`StoreError::Corrupt`].
    fn get_or_create_long_lived(
        &self,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError>;

    /// Load an existing 32-byte long-lived key (`None` if absent).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Corrupt`].
    fn load_long_lived(&self, name: &str)
    -> Result<Option<Zeroizing<[u8; KEY_BYTES]>>, StoreError>;

    /// Record a verified keyring backup timestamp (`store-keyring-verify`, section 4.7).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError>;

    /// Copy `epochs` from `src_schema` into `dst_schema` under the same `backend_id` (preserving
    /// raw 32-byte [`EpochKey`] material re-bound to `dst_schema`'s AAD), bumping `generation`.
    ///
    /// Used by conformance `Hooks::carry_keys` (in both `store-certify` and `store-postgres`
    /// conformance tests) so an archive exported from one scratch schema unwraps identically in a
    /// sibling scratch schema.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Corrupt`] /
    /// [`StoreError::Io`].
    fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError>;
}

/// High-level keyring handle pairing a [`KeyringBackend`] with a 30-second generation-checked,
/// zeroizing in-memory [`KeyringCache`] and an idle-expiry reaper (section 4.7).
pub struct Keyring {
    backend: Arc<dyn KeyringBackend>,
    cache: Arc<KeyringCache>,
    reaper_stop: Arc<(Mutex<bool>, Condvar)>,
    #[cfg(feature = "testkit")]
    reaper_idle_parks: Arc<AtomicUsize>,
    reaper: Option<JoinHandle<()>>,
}

impl Drop for Keyring {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.reaper_stop;
        let mut stopped = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *stopped = true;
        cvar.notify_all();
        drop(stopped);
        if let Some(handle) = self.reaper.take() {
            let _ = handle.join();
        }
    }
}

impl fmt::Debug for Keyring {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Keyring")
            .field("kind", &self.backend.kind())
            .finish_non_exhaustive()
    }
}

impl Keyring {
    /// Wrap `backend` with the default 30-second generation check interval.
    #[must_use]
    pub fn new(backend: Arc<dyn KeyringBackend>) -> Self {
        Self::with_reload_interval(backend, DEFAULT_GENERATION_CHECK_INTERVAL)
    }

    /// Wrap `backend` with an explicit generation check / idle-expiry interval (for tests
    /// verifying eviction and idle memory zeroization).
    ///
    /// The idle reaper schedules itself against the exact `last_checked + reload_interval`
    /// deadline so destroyed key material is evicted from memory within `reload_interval` even
    /// without incoming requests. If the background reaper thread cannot be started, caching is
    /// disabled so key material is never retained without an expiry bound.
    #[must_use]
    pub fn with_reload_interval(
        backend: Arc<dyn KeyringBackend>,
        reload_interval: Duration,
    ) -> Self {
        let interval = reload_interval.max(Duration::from_millis(1));
        let cache = Arc::new(KeyringCache::new(interval));
        let reaper_stop = Arc::new((Mutex::new(false), Condvar::new()));
        #[cfg(feature = "testkit")]
        let reaper_idle_parks = Arc::new(AtomicUsize::new(0));
        let cache_bg = Arc::clone(&cache);
        let stop_bg = Arc::clone(&reaper_stop);
        #[cfg(feature = "testkit")]
        let parks_bg = Arc::clone(&reaper_idle_parks);
        let reaper = match thread::Builder::new()
            .name("umbel-keyring-reaper".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*stop_bg;
                let mut stopped = lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                while !*stopped {
                    match cache_bg.time_until_expiry() {
                        None => {
                            #[cfg(feature = "testkit")]
                            parks_bg.fetch_add(1, Ordering::Release);
                            stopped = cvar
                                .wait(stopped)
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                        Some(wait) if wait.is_zero() => {
                            drop(stopped);
                            cache_bg.expire_if_idle();
                            stopped = lock
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                        Some(wait) => {
                            let (guard, _) = cvar
                                .wait_timeout(stopped, wait)
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            stopped = guard;
                            if *stopped {
                                break;
                            }
                            drop(stopped);
                            cache_bg.expire_if_idle();
                            stopped = lock
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                    }
                }
            }) {
            Ok(handle) => Some(handle),
            Err(_) => {
                cache.disable_caching();
                None
            }
        };
        Self {
            backend,
            cache,
            reaper_stop,
            #[cfg(feature = "testkit")]
            reaper_idle_parks,
            reaper,
        }
    }

    fn notify_reaper(&self) {
        let (lock, cvar) = &*self.reaper_stop;
        let _guard = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cvar.notify_all();
    }

    /// Underlying keyring backend.
    #[must_use]
    pub fn backend(&self) -> &Arc<dyn KeyringBackend> {
        &self.backend
    }

    /// Keyring kind (`Postgres` or `Files`).
    #[must_use]
    pub fn kind(&self) -> KeyringKind {
        self.backend.kind()
    }

    /// Build the honest [`ErasureHorizon`] description for a space on this keyring.
    #[must_use]
    pub fn erasure_horizon(&self, rotate_hours: u64, recovery_days: u64) -> ErasureHorizon {
        let kind = self.backend.kind();
        ErasureHorizon {
            keyring_kind: kind,
            rotate_hours,
            recovery_days,
            key_service_delay_days: self.backend.key_service_delay_days(),
            unbounded_file_copies: kind == KeyringKind::Files,
        }
    }

    /// Force an immediate generation check, dropping and zeroizing any evicted epoch keys.
    ///
    /// Called before every rotation step and after every epoch destruction (section 4.7).
    ///
    /// # Errors
    /// [`StoreError`] from the underlying backend.
    pub fn force_refresh(&self) -> Result<u64, StoreError> {
        let generation = self.cache.force_refresh(self.backend.as_ref())?;
        self.notify_reaper();
        Ok(generation)
    }

    /// Return the unwrapped [`EpochKey`] for `(backend_id, schema_name, epoch)`, checking the
    /// keyring generation at most every `reload_interval` (30s default) and loading on cache miss.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] if the epoch was destroyed or does not exist;
    /// [`StoreError::Unavailable`] / [`StoreError::Corrupt`].
    pub fn epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError> {
        let key =
            self.cache
                .get_or_load_epoch(self.backend.as_ref(), backend_id, schema_name, epoch)?;
        self.notify_reaper();
        Ok(key)
    }

    /// Derive the space [`LookupKey`] for `(backend_id, schema_name, space_id, epoch)`.
    ///
    /// # Errors
    /// Same as [`Self::epoch_key`].
    pub fn lookup_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        space_id: &str,
        epoch: u64,
    ) -> Result<LookupKey, StoreError> {
        let ek = self.epoch_key(backend_id, schema_name, epoch)?;
        Ok(derive_space_lookup_key(&ek, space_id, epoch))
    }

    /// Ensure an epoch key exists and populate the cache.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn ensure_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        period_id: u64,
    ) -> Result<EpochKey, StoreError> {
        let gen_before = self.cache.maybe_refresh(self.backend.as_ref())?;
        let key = self
            .backend
            .ensure_epoch_key(backend_id, schema_name, epoch, period_id)?;
        self.cache
            .insert_epoch(backend_id, schema_name, epoch, key.clone(), gen_before);
        self.notify_reaper();
        Ok(key)
    }

    /// Atomically select a period according to `allocation` under the backend period lock, ensure
    /// the epoch key exists, and populate the cache.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
        let gen_before = self.cache.maybe_refresh(self.backend.as_ref())?;
        let (key, period_id) = self.backend.ensure_epoch_key_in_allocation(
            backend_id,
            schema_name,
            epoch,
            allocation,
        )?;
        self.cache
            .insert_epoch(backend_id, schema_name, epoch, key.clone(), gen_before);
        self.notify_reaper();
        Ok((key, period_id))
    }

    /// Destroy an epoch key and immediately evict and zeroize it from the local cache, then
    /// reconcile the cache against the keyring's live set so concurrent destructions on other
    /// instances are never masked.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError> {
        let new_gen = self
            .backend
            .destroy_epoch_key(backend_id, schema_name, epoch)?;
        self.cache.evict_epoch(backend_id, schema_name, epoch);
        let _ = self.cache.force_refresh(self.backend.as_ref());
        self.notify_reaper();
        Ok(new_gen)
    }

    /// Get or create a long-lived key (`naming`, `attest`, `state_lookup`, `host:<name>`).
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn long_lived_key(&self, name: &str) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        let key = self
            .cache
            .get_or_load_long_lived(self.backend.as_ref(), name)?;
        self.notify_reaper();
        Ok(key)
    }

    /// Load an existing long-lived key without creating one if absent (read-only path for
    /// `workspace-doctor`, verification, and space opens).
    ///
    /// # Errors
    /// [`StoreError::NotFound`] if the key is not provisioned, or [`StoreError`] from the backend.
    pub fn load_long_lived_key(
        &self,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        let key = self.cache.load_long_lived(self.backend.as_ref(), name)?;
        self.notify_reaper();
        Ok(key)
    }

    /// Copy `epochs` from `src_schema` to `dst_schema` in the underlying keyring backend and
    /// refresh this cache's generation.
    ///
    /// # Errors
    /// [`StoreError`] from the underlying backend.
    pub fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        self.backend
            .copy_epoch_keys(backend_id, src_schema, dst_schema, epochs)?;
        // Evict every overwritten epoch from the in-memory cache so the next open reloads the
        // copied key material rather than reusing a pre-copy cached entry for the same epoch.
        for &epoch in epochs {
            self.cache.evict_epoch(backend_id, dst_schema, epoch);
        }
        let _ = self.cache.force_refresh(self.backend.as_ref());
        self.notify_reaper();
        Ok(())
    }

    /// Evict a set of `(backend_id, schema_name, epoch)` entries from this instance's in-memory
    /// cache. Used after another [`Keyring`] instance overwrites epoch key material in place.
    pub(crate) fn evict_epochs(&self, backend_id: &str, schema_name: &str, epochs: &[u64]) {
        for &epoch in epochs {
            self.cache.evict_epoch(backend_id, schema_name, epoch);
        }
    }

    /// Inspect whether `(backend_id, schema_name, epoch)` is currently cached in memory.
    #[must_use]
    pub fn has_cached_epoch(&self, backend_id: &str, schema_name: &str, epoch: u64) -> bool {
        self.cache.has_cached_epoch(backend_id, schema_name, epoch)
    }

    /// Last generation observed by the in-memory cache.
    #[must_use]
    pub fn cached_generation(&self) -> u64 {
        self.cache.cached_generation()
    }

    /// Number of times the idle reaper has observed an empty cache and entered its parked wait
    /// (test-only helper for deterministic empty-to-first-key wakeup verification).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn reaper_idle_park_count(&self) -> usize {
        self.reaper_idle_parks.load(Ordering::Acquire)
    }
}
