//! PostgreSQL host-state stores for shared deployments (phase 6 specification, sections 5.1–5.7;
//! D137, D145, D149, D235).
//!
//! All eight [`umbel_store::state`] traits live behind a dedicated `@state` schema (`us_<26
//! base32 HMAC(naming_key, "@state")>`) with its own epochs, forced per-command RLS, XChaCha20-
//! Poly1305 sealing + mirrors, `state_lookup` (+ `state_lookup_prev`) lookups for random keys,
//! and PostgreSQL `clock_timestamp()` for shared time comparisons.

pub mod authority;
mod authority_verify;
pub mod cursors;
mod deployment_registry;
pub mod events;
mod events_batch;
mod events_rows;
mod fs_cleanup;
pub mod keys;
pub mod limits;
mod limits_batch;
mod limits_cache;
mod limits_commit;
mod limits_move;
pub mod mirrors;
mod move_reserve;
pub mod nonces;
pub mod person;
mod person_rows;
pub mod rotation;
mod rotation_lookups;
mod rotation_maintenance;
mod rotation_reconcile;
mod rotation_rows;
pub mod schema;
pub mod tasks;
mod tasks_room;
pub mod usage;

use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::state::{Projection, StateError, StateResult};

use crate::connect::PgPool;
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{Keyring, NAMING_KEY, STATE_LOOKUP_KEY, STATE_LOOKUP_PREV_KEY};
use crate::schema::{STATE_SPACE_NAME, SchemaName};
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, PaddingBucket, ValueAad,
    encode_hex, lookup_value, open_mirror, open_value, seal_mirror, seal_value, unwrap_data_key,
    wrap_data_key,
};

pub use authority::AuthorityPinnedConn;
pub(crate) use authority::{commit_move_fenced_tx, run_with_move_authority_fence};
pub use cursors::PgCursorStore;
pub use events::{EventConsistencyReport, PgEventLog};
pub use keys::PgKeyStore;
pub use limits::PgLimitStore;
pub use nonces::PgNonceStore;
pub use person::PgPersonStore;
pub use rotation::{
    DEFAULT_INSTANCE_LIVE_TTL_MS, DeploymentInstance, PgDeploymentRegistry, PgStateKeyAdmin,
    StartupKeyLoadFence, StateMoveOpLease, versions_compatible,
};
pub use rotation_reconcile::{HostKeyBootstrapLock, verify_migrated_keys_in_keyring_map};
pub(crate) use rotation_reconcile::{assert_active_move_for_replace_tx, assert_active_move_tx};
pub use rotation_rows::{StateMoveAbortReport, StateMoveOwnership};
pub use schema::{
    STATE_ACCESS_TABLES, STATE_EPOCH_TABLES, STATE_SHARED_TABLES, all_state_tables,
    check_state_rls, migrate_state,
};
pub use tasks::PgTaskStore;
pub use usage::PgUsageStore;

/// Clock policy for shared time decisions across PostgreSQL state stores (section 5.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StateClockMode {
    /// Production shared-deployment default: use PostgreSQL's `pg_catalog.clock_timestamp()`
    /// inside every transaction so machines with skewed local clocks always agree on expiry,
    /// rate-limit windows, task leases, and person decision expiry.
    Database,
    /// Caller-supplied timestamps (`now_ms` / `TaskClock`): used by the conformance suite and
    /// `store-certify` to run deterministic synthetic-timestamp test cases.
    Caller,
}

/// Snapshot of `<state>.head`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateHeadRow {
    /// Monotonic dense journal sequence number.
    pub journal_seq: u64,
    /// Active write epoch on the `@state` schema.
    pub current_epoch: u64,
    /// All live epochs currently readable on the `@state` schema.
    pub live_epochs: Vec<u64>,
    /// Stable identifier of this `@state` store.
    pub store_id: String,
}

/// Checked-out PostgreSQL client guard for `@state` transactions: either a normal pooled client
/// (from an authority-verified pool when serving) or the exclusive mutex guard of a pinned
/// [`AuthorityPinnedConn`] (Class 2).
pub(crate) enum StateClientGuard {
    Pooled(Box<crate::connect::PooledPgClient>),
    Pinned(tokio::sync::OwnedMutexGuard<tokio_postgres::Client>),
}

impl std::ops::Deref for StateClientGuard {
    type Target = tokio_postgres::Client;

    fn deref(&self) -> &Self::Target {
        match self {
            Self::Pooled(c) => c,
            Self::Pinned(c) => c,
        }
    }
}

impl std::ops::DerefMut for StateClientGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        match self {
            Self::Pooled(c) => c,
            Self::Pinned(c) => c,
        }
    }
}

/// Shared context passed to all PostgreSQL host-state stores.
#[derive(Clone)]
pub struct PgStateContext {
    pool: PgPool,
    keyring: Arc<Keyring>,
    backend_id: String,
    schema: SchemaName,
    rotate_hours: u64,
    clock_mode: StateClockMode,
    key_namespace: Option<String>,
    active_move: Option<(String, String)>,
    pinned: Option<Box<AuthorityPinnedConn>>,
    bound_primary: Option<Arc<std::sync::OnceLock<crate::keyring::StatePrimaryIdentity>>>,
}

impl std::fmt::Debug for PgStateContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgStateContext")
            .field("backend_id", &self.backend_id)
            .field("schema", &self.schema)
            .field("rotate_hours", &self.rotate_hours)
            .field("clock_mode", &self.clock_mode)
            .finish_non_exhaustive()
    }
}

impl PgStateContext {
    /// Create a production `@state` context using PostgreSQL's `clock_timestamp()` (section 5.4).
    #[must_use]
    pub fn new(
        pool: PgPool,
        keyring: Arc<Keyring>,
        backend_id: String,
        schema: SchemaName,
        rotate_hours: u64,
    ) -> Self {
        Self {
            pool,
            keyring,
            backend_id,
            schema,
            rotate_hours,
            clock_mode: StateClockMode::Database,
            key_namespace: None,
            active_move: None,
            pinned: None,
            bound_primary: None,
        }
    }

    /// Return a clone of this context backed by a [`PgPool`] that runs a read-only authority
    /// check (`authority::verify_readonly_on_client`) on every newly created or reconnected
    /// physical connection BEFORE its first use, binding BOTH the pool and its serving lease
    /// (`PgDeploymentRegistry`) to the exact [`crate::keyring::StatePrimaryIdentity`] verified on
    /// the initial pool connection (Astra #1 + PR 2 review Blocker #1).
    ///
    /// Recycled connections incur zero extra roundtrips (`!client.is_closed()` only), preserving
    /// serving throughput while ensuring:
    /// - No newly created physical connection to an unbound, wrong, or superseded `@state`
    ///   primary can ever acknowledge a journal or state write.
    /// - If failover promotes a replica and rebinds `umbel_keyring.state_binding` to it, even a
    ///   healthy heartbeat connection that reaches the new primary detects the primary-identity
    ///   change against `bound_primary()`, revokes the serving lease, and closes the old pool so
    ///   no already-open pooled connection to the former primary survives failover.
    ///
    /// Scratch certification contexts (`key_namespace().is_some()`) are returned unchanged.
    ///
    /// # Errors
    /// [`StoreError`] if constructing the wrapped pool or verifying the initial connection fails.
    pub fn with_authority_verified_pool(self) -> Result<Self, StoreError> {
        if self.key_namespace.is_some() {
            return Ok(self);
        }
        let bound_primary = Arc::new(std::sync::OnceLock::new());
        let bound_bg = Arc::clone(&bound_primary);
        let check_ctx = Self {
            pinned: None,
            bound_primary: None,
            ..self.clone()
        };
        let check: crate::connect::ConnectionAuthorityCheck = Arc::new(move |client, peer_ip| {
            let ctx_bg = check_ctx.clone();
            let bound_inner = Arc::clone(&bound_bg);
            Box::pin(async move {
                let proof = authority::verify_readonly_on_client(client, &ctx_bg, peer_ip).await?;
                let expected = bound_inner.get_or_init(|| proof.primary.clone());
                if *expected != proof.primary {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "@state primary identity changed after pool binding (bound {}:{}, observed {}:{}); close this pool and restart",
                            expected.system_identifier,
                            expected.timeline_id,
                            proof.primary.system_identifier,
                            proof.primary.timeline_id,
                        )),
                    });
                }
                Ok(())
            })
        });
        let verified_pool = self.pool.with_authority_check(check)?;
        Ok(Self {
            pool: verified_pool,
            bound_primary: Some(bound_primary),
            ..self
        })
    }

    /// The authoritative primary identity to which this serving context's pool is bound
    /// (`Some` after [`Self::with_authority_verified_pool`]).
    pub(crate) fn bound_primary(&self) -> Option<&crate::keyring::StatePrimaryIdentity> {
        self.bound_primary
            .as_deref()
            .and_then(std::sync::OnceLock::get)
    }

    /// Test-only helper pinning `bound_primary` to an explicit [`crate::keyring::StatePrimaryIdentity`]
    /// so integration tests can verify failover detection when a heartbeat reaches a promoted
    /// replica while the serving pool was bound to the former primary.
    #[cfg(any(test, feature = "testkit"))]
    #[must_use]
    pub fn with_bound_primary_for_test(
        mut self,
        primary: crate::keyring::StatePrimaryIdentity,
    ) -> Self {
        let cell = Arc::new(std::sync::OnceLock::new());
        let _ = cell.set(primary);
        self.bound_primary = Some(cell);
        self
    }

    /// Return a clone of the primary identity bound by [`Self::with_authority_verified_pool`].
    #[cfg(any(test, feature = "testkit"))]
    #[must_use]
    pub fn bound_primary_for_test(&self) -> Option<crate::keyring::StatePrimaryIdentity> {
        self.bound_primary().cloned()
    }

    /// Bind this context to an already authority-verified [`AuthorityPinnedConn`] so every store
    /// checkout reuses that exact physical PostgreSQL connection (Class 2).
    #[must_use]
    pub fn with_pinned_connection(mut self, pinned: AuthorityPinnedConn) -> Self {
        self.pinned = Some(Box::new(pinned));
        self
    }

    /// Return the pinned [`crate::keyring::StateAuthorityProof`] if this context was bound via
    /// [`Self::with_pinned_connection`].
    pub(crate) fn pinned_authority_proof(&self) -> Option<&crate::keyring::StateAuthorityProof> {
        self.pinned.as_deref().map(AuthorityPinnedConn::proof)
    }

    /// Return the dedicated socket peer IP of the pinned [`AuthorityPinnedConn`], if bound.
    pub(crate) fn pinned_peer_ip(&self) -> Option<std::net::IpAddr> {
        self.pinned.as_deref().and_then(|p| p.conn().peer_ip())
    }

    /// Bind this context to an active `store-move --state` reservation `move_id` AND its
    /// random 128-bit attempt token returned by `reserve_for_state_move`, fencing out delayed
    /// pooled transactions from any earlier dropped or aborted attempt (Astra B1 + B3 + B4).
    #[must_use]
    pub fn with_active_move_attempt(
        &self,
        move_id: impl Into<String>,
        attempt_token: impl Into<String>,
    ) -> Self {
        let mut cloned = self.clone();
        cloned.active_move = Some((move_id.into(), attempt_token.into()));
        cloned
    }

    /// Optional active `store-move --state` reservation id fencing pooled import writes.
    #[must_use]
    pub fn active_move_id(&self) -> Option<&str> {
        self.active_move.as_ref().map(|(id, _)| id.as_str())
    }

    /// Optional `(move_id, attempt_token)` pair fencing pooled import writes against a superseded
    /// or aborted `store-move --state` attempt.
    #[must_use]
    pub fn active_move_attempt(&self) -> Option<(&str, &str)> {
        self.active_move
            .as_ref()
            .map(|(id, tok)| (id.as_str(), tok.as_str()))
    }

    /// Check out a runtime client for this context: reuses the pinned [`AuthorityPinnedConn`]
    /// when bound, or checks out from the pool (whose connection factory verifies authority per
    /// physical connection when constructed via [`Self::with_authority_verified_pool`]).
    pub(crate) async fn checkout_client(&self) -> Result<StateClientGuard, StoreError> {
        if let Some(ref pinned) = self.pinned {
            return Ok(StateClientGuard::Pinned(
                Arc::clone(pinned.conn().client()).lock_owned().await,
            ));
        }
        let client = self
            .pool
            .inner()
            .get()
            .await
            .map_err(|e| map_pool_error(&e))?;
        Ok(StateClientGuard::Pooled(Box::new(client)))
    }

    /// Override the clock mode (testkit and unit tests only; live production stores always use
    /// [`StateClockMode::Database`]).
    #[cfg(any(test, feature = "testkit"))]
    #[must_use]
    pub fn with_clock_mode(mut self, mode: StateClockMode) -> Self {
        self.clock_mode = mode;
        self
    }

    /// Configure an isolated scratch certification context for `store-certify`: isolates
    /// [`PgKeyStore`] under `certify:<namespace>:*` and enables [`StateClockMode::Caller`] for
    /// deterministic time-advance conformance cases, while refusing to bind to the production
    /// `@state` schema.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `namespace` is invalid or `self.schema` is the live `@state`
    /// schema.
    pub fn for_scratch_certify(self, namespace: impl Into<String>) -> Result<Self, StoreError> {
        let mut ctx = self.for_scratch_certify_db_clock(namespace)?;
        ctx.clock_mode = StateClockMode::Caller;
        Ok(ctx)
    }

    /// Configure an isolated scratch certification context keeping [`StateClockMode::Database`]
    /// (PostgreSQL `clock_timestamp()`), isolating [`PgKeyStore`] under `certify:<namespace>:*`
    /// while refusing to bind to the production `@state` schema.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `namespace` is invalid or `self.schema` is the live `@state`
    /// schema.
    pub fn for_scratch_certify_db_clock(
        mut self,
        namespace: impl Into<String>,
    ) -> Result<Self, StoreError> {
        let ns = namespace.into();
        if ns.is_empty()
            || !ns
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(StoreError::invalid("invalid certify key namespace"));
        }
        let naming = self
            .keyring_call(|| self.keyring.load_long_lived_key(NAMING_KEY))
            .map_err(|err| match err {
                StoreError::NotFound => StoreError::invalid(
                    "cannot enable scratch certification without a provisioned naming key to verify this schema is not production @state",
                ),
                other => other,
            })?;
        let prod_state_schema = SchemaName::for_space(&naming, STATE_SPACE_NAME);
        if prod_state_schema == self.schema {
            return Err(StoreError::invalid(
                "scratch certification cannot run on the production @state schema",
            ));
        }
        self.key_namespace = Some(ns);
        self.clock_mode = StateClockMode::Database;
        Ok(self)
    }

    /// Isolate [`PgKeyStore`] entries under `certify:<namespace>:*` for scratch conformance runs.
    #[cfg(any(test, feature = "testkit"))]
    #[must_use]
    pub fn with_key_namespace(mut self, namespace: impl Into<String>) -> Self {
        self.key_namespace = Some(namespace.into());
        self
    }

    /// Optional [`PgKeyStore`] namespace prefix (`None` in production).
    #[must_use]
    pub fn key_namespace(&self) -> Option<&str> {
        self.key_namespace.as_deref()
    }

    /// Runtime connection pool.
    #[must_use]
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Keyring handle.
    #[must_use]
    pub fn keyring(&self) -> &Arc<Keyring> {
        &self.keyring
    }

    /// Backend instance id.
    #[must_use]
    pub fn backend_id(&self) -> &str {
        &self.backend_id
    }

    /// Validated `@state` schema name (`us_<26 base32>`).
    #[must_use]
    pub fn schema(&self) -> &SchemaName {
        &self.schema
    }

    /// Epoch rotation interval in hours.
    #[must_use]
    pub const fn rotate_hours(&self) -> u64 {
        self.rotate_hours
    }

    /// Active clock mode (`Database` in production; `Caller` in conformance).
    #[must_use]
    pub const fn clock_mode(&self) -> StateClockMode {
        self.clock_mode
    }

    /// Return a copy of this context backed by a different [`Keyring`] (for example, a keyring
    /// configured with a deterministic test [`crate::PgClock`]).
    #[must_use]
    pub fn with_keyring(&self, keyring: Arc<Keyring>) -> Self {
        let mut cloned = self.clone();
        cloned.keyring = keyring;
        cloned
    }

    /// Open a [`PgStateKeyAdmin`] for `@state` epoch initialization, rotation, and destruction.
    #[must_use]
    pub fn key_admin(&self) -> PgStateKeyAdmin {
        PgStateKeyAdmin::new(self.clone())
    }

    /// Open a [`PgDeploymentRegistry`] for shared-deployment instance registration, heartbeat,
    /// peer compatibility, and PostgreSQL clock-skew checks (sections 5.4 and 5.6).
    #[must_use]
    pub fn deployment_registry(&self) -> PgDeploymentRegistry {
        PgDeploymentRegistry::new(self.clone())
    }

    /// Query PostgreSQL's current `clock_timestamp()` in Unix epoch milliseconds (section 5.4).
    ///
    /// # Errors
    /// [`StoreError`] on database error.
    pub fn query_db_clock_ms(&self) -> Result<i64, StoreError> {
        let ctx_bg = self.clone();
        self.pool.runtime().block_on(async move {
            let client = ctx_bg.checkout_client().await?;
            query_clock_ms_client(&client).await
        })
    }

    /// Execute a keyring lookup safely from either a plain blocking thread or inside
    /// `PgRuntime`'s dedicated multi-thread worker (after the public entry point already passed
    /// `umbel_store::blocking::check()`).
    fn keyring_call<T>(&self, f: impl FnOnce() -> Result<T, StoreError>) -> Result<T, StoreError> {
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::block_in_place(|| umbel_store::blocking::in_blocking(f))
        } else {
            f()
        }
    }

    /// Load the unwrapped [`EpochKey`] for `epoch` on this `@state` schema.
    pub(crate) fn epoch_key(&self, epoch: u64) -> Result<EpochKey, StoreError> {
        self.keyring_call(|| {
            self.keyring
                .epoch_key(&self.backend_id, self.schema.as_str(), epoch)
        })
    }

    /// Derive the epoch-scoped [`LookupKey`] for `epoch` on this `@state` schema.
    pub(crate) fn epoch_lookup_key(&self, epoch: u64) -> Result<LookupKey, StoreError> {
        self.keyring_call(|| {
            self.keyring.lookup_key(
                &self.backend_id,
                self.schema.as_str(),
                STATE_SPACE_NAME,
                epoch,
            )
        })
    }

    /// Load the current `state_lookup` key and optional `state_lookup_prev` fallback key (5.3).
    ///
    /// Fails closed with [`StoreError::Corrupt`] if `state_lookup` is missing rather than
    /// silently minting a replacement key (which would reset nonce replay and rate-limit
    /// protection on an incomplete or rolled-back keyring).
    pub(crate) fn state_lookup_keys(&self) -> Result<(LookupKey, Option<LookupKey>), StoreError> {
        self.keyring_call(|| {
            let cur = match self.keyring.load_long_lived_key(STATE_LOOKUP_KEY) {
                Ok(k) => LookupKey::from_zeroizing(k),
                Err(StoreError::NotFound) => {
                    return Err(StoreError::Corrupt(
                        "missing `state_lookup` key in keyring; the keyring database may be incomplete or rolled back"
                            .to_owned(),
                    ));
                }
                Err(err) => return Err(err),
            };
            let prev = self
                .keyring
                .load_long_lived_optional(STATE_LOOKUP_PREV_KEY)?
                .map(LookupKey::from_zeroizing);
            Ok((cur, prev))
        })
    }

    /// Load `(state_lookup, state_lookup_prev)` after forcing a keyring generation check and
    /// verifying both keys came from the same generation (used under serialization locks for
    /// single-use operations across concurrent rotations).
    pub(crate) fn state_lookup_keys_consistent(
        &self,
    ) -> Result<(LookupKey, Option<LookupKey>), StoreError> {
        let (_, _, cur, prev) = self.state_lookup_keys_consistent_with_stamp()?;
        Ok((cur, prev))
    }

    #[allow(clippy::type_complexity)]
    pub(crate) fn state_lookup_keys_consistent_with_stamp(
        &self,
    ) -> Result<(u64, (u64, u64), LookupKey, Option<LookupKey>), StoreError> {
        self.keyring_call(|| {
            let (generation, stamp, cur, prev) =
                self.keyring.load_state_lookup_pair_fresh_with_stamp()?;
            Ok((
                generation,
                stamp,
                LookupKey::from_zeroizing(cur),
                prev.map(LookupKey::from_zeroizing),
            ))
        })
    }

    /// Force a keyring generation check and return the generation with the stamp of the
    /// `state_lookup` pair still published for it, `(0, 0)` when a reconciliation or clear has
    /// withdrawn the pair since it was loaded (so a bracketing caller retries and reloads it).
    pub(crate) fn force_refresh_keyring_gen_and_stamp(
        &self,
    ) -> Result<(u64, (u64, u64)), StoreError> {
        self.keyring_call(|| {
            let generation = self.keyring.force_refresh()?;
            Ok((
                generation,
                self.keyring.published_state_lookup_pair_stamp(generation),
            ))
        })
    }

    /// Derive a secret-keyed PostgreSQL advisory lock pair `(k1, k2)` from `NAMING_KEY` (which
    /// stays stable across `state_lookup` and epoch rotations) so `pg_locks` never discloses
    /// unkeyed hashes of logical keys (such as IP addresses, principals, nonces, or usage IDs).
    ///
    /// Fails closed with [`StoreError::Corrupt`] if `naming` is missing rather than silently
    /// minting a replacement key.
    pub(crate) fn secret_advisory_lock_key(
        &self,
        domain: &str,
        logical_key: &str,
    ) -> Result<(i32, i32), StoreError> {
        use hmac::{Hmac, KeyInit, Mac};
        use sha2::Sha256;

        let naming = self.keyring_call(|| match self.keyring.load_long_lived_key(NAMING_KEY) {
            Ok(k) => Ok(k),
            Err(StoreError::NotFound) => Err(StoreError::Corrupt(
                "missing `naming` key in keyring; the keyring database may be incomplete or rolled back"
                    .to_owned(),
            )),
            Err(err) => Err(err),
        })?;
        let mut mac = Hmac::<Sha256>::new_from_slice(&*naming)
            .map_err(|_| StoreError::Corrupt("invalid naming key length".to_owned()))?;
        mac.update(b"umbel-state-advisory-lock/1\0");
        mac.update(self.schema.as_str().as_bytes());
        mac.update(b"\0");
        mac.update(domain.as_bytes());
        mac.update(b"\0");
        mac.update(logical_key.as_bytes());
        let tag = mac.finalize().into_bytes();
        let k1 = i32::from_be_bytes([tag[0], tag[1], tag[2], tag[3]]);
        let k2 = i32::from_be_bytes([tag[4], tag[5], tag[6], tag[7]]);
        Ok((k1, k2))
    }
}

/// Bundle of all eight PostgreSQL host-state store implementations over one [`PgStateContext`].
#[derive(Clone)]
pub struct PgStateStores {
    /// Single-use nonces.
    pub nonces: Arc<PgNonceStore>,
    /// Sliding-window rate limits.
    pub limits: Arc<PgLimitStore>,
    /// Person decisions and logins.
    pub person: Arc<PgPersonStore>,
    /// Single-transaction journal and projected event streams.
    pub events: Arc<PgEventLog>,
    /// Per-space event cursors.
    pub cursors: Arc<PgCursorStore>,
    /// Durable MCP tasks.
    pub tasks: Arc<PgTaskStore>,
    /// Usage events and drop counters.
    pub usage: Arc<PgUsageStore>,
    /// Race-safe host keys in the keyring.
    pub keys: Arc<PgKeyStore>,
}

impl PgStateStores {
    /// Construct all eight state stores sharing `ctx` and using `projection` for the event log.
    #[must_use]
    pub fn new(ctx: PgStateContext, projection: Arc<dyn Projection>) -> Self {
        let keys = match ctx.key_namespace() {
            Some(ns) => Arc::new(PgKeyStore::with_namespace(Arc::clone(ctx.keyring()), ns)),
            None => Arc::new(PgKeyStore::with_state_context(ctx.clone())),
        };
        Self {
            nonces: Arc::new(PgNonceStore::new(ctx.clone())),
            limits: Arc::new(PgLimitStore::new(ctx.clone())),
            person: Arc::new(PgPersonStore::new(ctx.clone())),
            events: Arc::new(PgEventLog::new(ctx.clone(), projection)),
            cursors: Arc::new(PgCursorStore::new(ctx.clone())),
            tasks: Arc::new(PgTaskStore::new(ctx.clone())),
            usage: Arc::new(PgUsageStore::new(ctx)),
            keys,
        }
    }
}

/// Map a [`StoreError`] to [`StateError`] tagged with `store`.
pub(crate) fn map_store_to_state(store: &'static str, err: StoreError) -> StateError {
    match err {
        StoreError::Busy => StateError::Timeout { store },
        StoreError::Unavailable { retryable } => StateError::Unavailable {
            store,
            retryable,
            message: "state backend unavailable".to_owned(),
        },
        StoreError::Invalid(reason) => StateError::Invalid(reason),
        StoreError::Conflict { current } => {
            StateError::Conflict(current.unwrap_or_else(|| "concurrent state conflict".to_owned()))
        }
        StoreError::Corrupt(message) => StateError::Corrupt { store, message },
        // A line of a retired or newer version (`LineError::into_store`): the operator's, which
        // the host tells apart by its variant.
        StoreError::MigrationRequired(message) => StateError::MigrationRequired { store, message },
        StoreError::UpgradeRequired(message) => StateError::UpgradeRequired { store, message },
        other => StateError::Failed {
            store,
            message: other.to_string(),
        },
    }
}

/// Read PostgreSQL's `clock_timestamp()` in epoch milliseconds inside an open transaction.
pub(crate) async fn query_clock_ms_tx(tx: &Transaction<'_>) -> Result<i64, StoreError> {
    let row = tx
        .query_typed_one(
            "SELECT pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) * 1000)::bigint",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    Ok(row.get(0))
}

async fn query_clock_ms_client(client: &tokio_postgres::Client) -> Result<i64, StoreError> {
    let row = client
        .query_typed_one(
            "SELECT pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) * 1000)::bigint",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    Ok(row.get(0))
}

/// Resolve the effective `now_ms` inside a transaction according to `ctx.clock_mode()`.
pub(crate) async fn effective_now_tx(
    tx: &Transaction<'_>,
    mode: StateClockMode,
    caller_now_ms: i64,
) -> Result<i64, StoreError> {
    match mode {
        StateClockMode::Database => query_clock_ms_tx(tx).await,
        StateClockMode::Caller => Ok(caller_now_ms),
    }
}

/// Read `<state>.head` (unlocked).
pub(crate) async fn read_state_head(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<StateHeadRow, StoreError> {
    let sql = format!(
        "SELECT journal_seq, current_epoch, live_epochs, store_id \
         FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1",
        s = schema.as_str()
    );
    let row = tx
        .query_typed_opt(&sql, &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing {}.head row", schema.as_str())))?;
    parse_state_head(&row)
}

/// Lock `<state>.head FOR UPDATE`.
pub(crate) async fn lock_state_head(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<StateHeadRow, StoreError> {
    let sql = format!(
        "SELECT journal_seq, current_epoch, live_epochs, store_id \
         FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
        s = schema.as_str()
    );
    let row = tx
        .query_typed_opt(&sql, &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing {}.head row", schema.as_str())))?;
    parse_state_head(&row)
}

/// Lock `<state>.head FOR NO KEY UPDATE` (serializes journal sequence writers against each other
/// and against epoch rotation's `FOR UPDATE`, without blocking `FOR KEY SHARE` epoch pinning used
/// by per-space event rebuilds).
pub(crate) async fn lock_state_head_no_key_update(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<StateHeadRow, StoreError> {
    let sql = format!(
        "SELECT journal_seq, current_epoch, live_epochs, store_id \
         FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1 FOR NO KEY UPDATE",
        s = schema.as_str()
    );
    let row = tx
        .query_typed_opt(&sql, &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing {}.head row", schema.as_str())))?;
    parse_state_head(&row)
}

/// Lock `<state>.head FOR KEY SHARE` (blocks epoch retirement/switch via `FOR UPDATE` from
/// dropping `current_epoch` underneath a per-space rebuild while staying compatible with
/// concurrent `FOR NO KEY UPDATE` journal appends on unrelated spaces).
pub(crate) async fn key_share_state_head(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<StateHeadRow, StoreError> {
    let sql = format!(
        "SELECT journal_seq, current_epoch, live_epochs, store_id \
         FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1 FOR KEY SHARE",
        s = schema.as_str()
    );
    let row = tx
        .query_typed_opt(&sql, &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing {}.head row", schema.as_str())))?;
    parse_state_head(&row)
}

/// Lock `<state>.head FOR KEY SHARE` (blocks epoch destruction/switch via `FOR UPDATE` from
/// dropping `current_epoch` underneath an active non-journal state write while staying compatible
/// with concurrent `FOR NO KEY UPDATE` journal appends and other non-journal state writes).
pub(crate) async fn share_state_head(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<StateHeadRow, StoreError> {
    key_share_state_head(tx, schema).await
}

fn parse_state_head(row: &tokio_postgres::Row) -> Result<StateHeadRow, StoreError> {
    let journal_seq = u64::try_from(row.get::<_, i64>(0))
        .map_err(|_| StoreError::Corrupt("negative journal_seq in @state.head".to_owned()))?;
    let current_epoch = u64::try_from(row.get::<_, i64>(1))
        .map_err(|_| StoreError::Corrupt("negative current_epoch in @state.head".to_owned()))?;
    let raw_live: Vec<i64> = row.get(2);
    let mut live_epochs = Vec::with_capacity(raw_live.len());
    for ep in raw_live {
        live_epochs.push(u64::try_from(ep).map_err(|_| {
            StoreError::Corrupt("negative epoch in @state.head.live_epochs".to_owned())
        })?);
    }
    Ok(StateHeadRow {
        journal_seq,
        current_epoch,
        live_epochs,
        store_id: row.get(3),
    })
}

/// `(wrapped_key, sealed_mirror, sealed_payload)` triple returned by [`seal_state_row`].
pub(crate) type SealedStateRow = (Vec<u8>, Vec<u8>, Vec<u8>);

/// Seal a mirror + one payload column under a fresh random [`DataKey`] wrapped under `epoch_key`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_state_row<M: serde::Serialize>(
    epoch_key: &EpochKey,
    epoch: u64,
    table: &str,
    row_pk: impl AsRef<[u8]>,
    row_id: &str,
    column: &str,
    mirror: &M,
    payload: &[u8],
    bucket: PaddingBucket,
) -> Result<SealedStateRow, StoreError> {
    let dk = DataKey::generate()?;
    let wrapped_key = wrap_data_key(
        epoch_key,
        STATE_SPACE_NAME,
        epoch,
        table,
        row_pk.as_ref(),
        &dk,
    )?;
    let (sealed_mirror, _) = seal_mirror(&dk, STATE_SPACE_NAME, table, AAD_VERSION_V2, mirror)?;
    let v_aad = ValueAad {
        space_id: STATE_SPACE_NAME,
        table,
        row_id,
        rev: 0,
        column,
    };
    let sealed_val = seal_value(&dk, &v_aad, payload, bucket)?;
    Ok((wrapped_key, sealed_mirror, sealed_val))
}

/// Unwrap a row's [`DataKey`] and open its mirror (`M`).
pub(crate) fn open_state_mirror<M: serde::de::DeserializeOwned>(
    ctx: &PgStateContext,
    epoch: u64,
    table: &str,
    row_pk: impl AsRef<[u8]>,
    wrapped_key: &[u8],
    sealed_mirror: &[u8],
) -> Result<(DataKey, M), StoreError> {
    let ek = ctx.epoch_key(epoch)?;
    let dk = unwrap_data_key(
        &ek,
        STATE_SPACE_NAME,
        epoch,
        table,
        row_pk.as_ref(),
        wrapped_key,
    )?;
    let (mirror, _) = open_mirror(&dk, STATE_SPACE_NAME, table, AAD_VERSION_V2, sealed_mirror)?;
    Ok((dk, mirror))
}

/// Open a sealed `PaddingBucket::Content` value column using an already-unwrapped [`DataKey`].
pub(crate) fn open_state_value(
    dk: &DataKey,
    table: &str,
    row_id: &str,
    column: &str,
    ciphertext: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let v_aad = ValueAad {
        space_id: STATE_SPACE_NAME,
        table,
        row_id,
        rev: 0,
        column,
    };
    open_value(dk, &v_aad, ciphertext, PaddingBucket::Content)
}

/// Open a sealed `PaddingBucket::Identifier` value column using an already-unwrapped [`DataKey`].
pub(crate) fn open_state_identifier(
    dk: &DataKey,
    table: &str,
    row_id: &str,
    column: &str,
    ciphertext: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let v_aad = ValueAad {
        space_id: STATE_SPACE_NAME,
        table,
        row_id,
        rev: 0,
        column,
    };
    open_value(dk, &v_aad, ciphertext, PaddingBucket::Identifier)
}

/// Compute lookup digests under `(cur, prev)` for a key domain.
pub(crate) fn state_key_candidates(
    cur: &LookupKey,
    prev: Option<&LookupKey>,
    domain: LookupDomain,
    raw: &[u8],
) -> (Vec<u8>, Vec<Vec<u8>>) {
    let primary = lookup_value(cur, domain, raw);
    let mut all = vec![primary.clone()];
    if let Some(prev_key) = prev {
        let p = lookup_value(prev_key, domain, raw);
        if p != primary {
            all.push(p);
        }
    }
    (primary, all)
}

/// Compute composite `row_pk` hex string for a binary lookup primary key.
pub(crate) fn pk_hex(bytes: &[u8]) -> String {
    encode_hex(bytes)
}

/// Validate a space id (`^[a-z][a-z0-9-]{0,62}$`), matching `store-embedded`.
pub(crate) fn validate_space_id(space: &str) -> StateResult<()> {
    let mut bytes = space.bytes();
    let ok = bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && space.len() <= 63
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if ok {
        Ok(())
    } else {
        Err(StateError::invalid(format!(
            "`{space}` is not a valid space id"
        )))
    }
}

#[cfg(windows)]
pub use fs_cleanup::{
    WindowsFrozenSqliteSnapshot, capture_windows_sqlite_snapshot,
    safe_unlink_verified_windows_sqlite_file,
};
pub use fs_cleanup::{
    recover_staged_unlinks_in_dir, safe_rmdir_if_empty_in_dir, safe_unlink_in_dir,
    safe_unlink_verified_in_dir,
};
