//! The idempotency step's store (`spec/idempotency.md`, S12): the interface a host may supply,
//! and the default, which keeps everything in memory for this process only.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::result::CommandResult;

/// The state of an [`IdempotencyRecord`] (S6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[non_exhaustive]
pub enum IdempotencyRecordState {
    /// The handler runs, or ran and was never heard from again (S7): live until
    /// [`IdempotencyRecord::lease_ends_at`], never settled after that.
    Reserved,
    /// The handler's result is kept in [`IdempotencyRecord::result`].
    Stored,
    /// Nobody can say whether the call was applied: its handler returned `TIMEOUT` or panicked.
    Unknown,
}

/// What the store holds for one scope (K5: the caller's principal binding, the command and the
/// key). Times are milliseconds on the step's clock, the server's, never the caller's (S8).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdempotencyRecord {
    /// The identity of the reservation this record was made for (S5, S12).
    pub reservation: String,
    /// The call's digest (S4).
    pub digest: String,
    /// When the key was reserved.
    pub reserved_at: i64,
    /// When the record stops answering repeats: `reserved_at + ttl_ms` (S8). Inclusive.
    pub expires_at: i64,
    /// When a reservation still unsettled stops being live and is treated as never settled: the
    /// call's deadline plus `lease_ms`, or `reserved_at + lease_ms` for a call without one (S7).
    /// Inclusive.
    pub lease_ends_at: i64,
    /// Where the call stands.
    pub state: IdempotencyRecordState,
    /// The handler's result, when [`Self::state`] is [`IdempotencyRecordState::Stored`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<CommandResult<Value>>,
}

/// A reservation to make: the record's digest and times, without its identity or state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdempotencyReservation {
    /// The call's digest (S4).
    pub digest: String,
    /// See [`IdempotencyRecord::reserved_at`].
    pub reserved_at: i64,
    /// See [`IdempotencyRecord::expires_at`].
    pub expires_at: i64,
    /// See [`IdempotencyRecord::lease_ends_at`].
    pub lease_ends_at: i64,
}

impl IdempotencyReservation {
    /// The record this reservation makes, under `reservation`.
    pub fn into_record(self, reservation: impl Into<String>) -> IdempotencyRecord {
        IdempotencyRecord {
            reservation: reservation.into(),
            digest: self.digest,
            reserved_at: self.reserved_at,
            expires_at: self.expires_at,
            lease_ends_at: self.lease_ends_at,
            state: IdempotencyRecordState::Reserved,
            result: None,
        }
    }
}

/// What [`IdempotencyStore::reserve`] did.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum IdempotencyReserveOutcome {
    /// The key was free and is now reserved under this identity, unique to the reservation.
    Reserved(String),
    /// A record that has not expired holds the key; nothing changed.
    Held(Box<IdempotencyRecord>),
}

/// How a reservation is settled (S6).
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum IdempotencySettlement {
    /// The handler's result, to keep.
    Result(Box<CommandResult<Value>>),
    /// Never settled: nobody can say whether the call was applied.
    Unknown,
}

/// Why an [`IdempotencyStore`] operation failed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum IdempotencyStoreError {
    /// Underlying storage or transport I/O failure.
    Io(String),
    /// Failed to serialize or deserialize a stored record.
    Serialization(String),
    /// Any other store-defined failure.
    Other(String),
}

impl IdempotencyStoreError {
    /// Wrap a store-specific error message as [`Self::Other`].
    pub fn other(message: impl Into<String>) -> Self {
        Self::Other(message.into())
    }
}

impl std::fmt::Display for IdempotencyStoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(message) | Self::Serialization(message) | Self::Other(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for IdempotencyStoreError {}

/// The store of the idempotency step (`spec/idempotency.md`, S12). Each method is atomic for its
/// scope: of two calls for one scope that find nothing, exactly one reserves, also on a
/// multi-threaded runtime. A store shared by several processes gives the step's promise across
/// them (S13); [`InMemoryIdempotencyStore`] does not.
///
/// An `Err` is the store's own failure. From [`Self::reserve`] it fails the call before its
/// handler runs, with a retryable `INTERNAL_ERROR` that says nothing ran and the key is not held
/// (S12); from the others it leaves the reservation to its lease (S7), and the
/// handler's result still stands.
#[async_trait]
pub trait IdempotencyStore: Send + Sync {
    /// Reserve the key of `scope` for `request`, unless a record that has not expired at `now`
    /// holds it: then report that record, changing nothing.
    async fn reserve(
        &self,
        scope: &str,
        request: IdempotencyReservation,
        now: i64,
    ) -> Result<IdempotencyReserveOutcome, IdempotencyStoreError>;

    /// Settle `reservation` as `settlement` says. Does nothing when the scope no longer holds
    /// that reservation (it was released, or the key was reserved again).
    async fn complete(
        &self,
        scope: &str,
        reservation: &str,
        settlement: IdempotencySettlement,
    ) -> Result<(), IdempotencyStoreError>;

    /// Remove `reservation`, so a repeat runs. Does nothing when the scope no longer holds it.
    async fn release(&self, scope: &str, reservation: &str) -> Result<(), IdempotencyStoreError>;

    /// The record of `scope` that has not expired at `now`, if any.
    async fn get(
        &self,
        scope: &str,
        now: i64,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError>;
}

/// Reservation identities, unique in this process.
static RESERVATIONS: AtomicU64 = AtomicU64::new(0);

/// A new reservation identity: a process-wide count and, where the OS random source answers,
/// 64 random bits, so identities from two processes sharing a host's store do not collide.
pub(crate) fn next_reservation() -> String {
    let count = RESERVATIONS.fetch_add(1, Ordering::Relaxed) + 1;
    match crate::canonical::new_dispatch_id() {
        Ok(Some(random)) => format!("{count}-{random}"),
        _ => count.to_string(),
    }
}

/// The text of the refusal of a full [`InMemoryIdempotencyStore`] (S12).
pub const IDEMPOTENCY_STORE_FULL: &str = "the idempotency store is full";

struct Records {
    by_scope: HashMap<String, IdempotencyRecord>,
    expiries: BTreeSet<(i64, String)>,
}

impl Records {
    fn remove(&mut self, scope: &str) {
        if let Some((key, record)) = self.by_scope.remove_entry(scope) {
            self.expiries.remove(&(record.expires_at, key));
        }
    }

    fn sweep(&mut self, now: i64, sweep_at: usize) {
        // Each insert pays for at most one removal. Even staggered expiries
        // never require a scan of the live records.
        while let Some((at, _)) = self.expiries.first() {
            if now <= *at {
                break;
            }
            let (_, scope) = self.expiries.pop_first().unwrap();
            self.by_scope.remove(&scope);
        }
        // Return spare buckets after a peak, with room to grow before reallocating.
        let capacity = self.by_scope.capacity();
        if capacity / 2 > sweep_at && self.by_scope.len() < capacity / 4 {
            self.by_scope
                .shrink_to(sweep_at.max(2 * self.by_scope.len()));
        }
    }
}

/// The default store: in memory, for this process only. A restart forgets every key, and a
/// repeat that reaches another process finds nothing there (S13). Each method holds one
/// `std::sync::Mutex` for its whole decision and never across an `.await`.
///
/// A new reservation removes records past their expiry. The store sets no cap on live
/// records unless given one with [`Self::with_max_entries`].
pub struct InMemoryIdempotencyStore {
    records: Mutex<Records>,
    sweep_at: usize,
    max_entries: Option<usize>,
}

impl Default for InMemoryIdempotencyStore {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for InMemoryIdempotencyStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InMemoryIdempotencyStore")
            .field("size", &self.len())
            .finish()
    }
}

impl InMemoryIdempotencyStore {
    /// An empty store that reclaims spare capacity above 10,000 scopes.
    pub fn new() -> Self {
        Self::with_sweep_at(10_000)
    }

    /// An empty store that reclaims spare capacity above `sweep_at` scopes (at least 1).
    pub fn with_sweep_at(sweep_at: usize) -> Self {
        let sweep_at = sweep_at.max(1);
        Self {
            records: Mutex::new(Records {
                by_scope: HashMap::new(),
                expiries: BTreeSet::new(),
            }),
            sweep_at,
            max_entries: None,
        }
    }

    /// This store, holding at most `max_entries` records that have not expired (at least 1).
    /// Once it holds that many, [`IdempotencyStore::reserve`] refuses a new key with
    /// [`IdempotencyStoreError::Other`] carrying [`IDEMPOTENCY_STORE_FULL`], which fails the call
    /// before its handler with a retryable `INTERNAL_ERROR` (S12); the keys it holds still answer
    /// their repeats.
    #[must_use]
    pub fn with_max_entries(mut self, max_entries: usize) -> Self {
        self.max_entries = Some(max_entries.max(1));
        self
    }

    /// How many scopes the store holds, expired ones included until a sweep.
    pub fn len(&self) -> usize {
        self.lock().by_scope.len()
    }

    /// Whether the store holds no scope.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Records> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The live record of `scope` in `records`, removing it once expired.
    fn live<'a>(records: &'a mut Records, scope: &str, now: i64) -> Option<&'a IdempotencyRecord> {
        if records
            .by_scope
            .get(scope)
            .is_some_and(|record| now > record.expires_at)
        {
            records.remove(scope);
        }
        records.by_scope.get(scope)
    }
}

#[async_trait]
impl IdempotencyStore for InMemoryIdempotencyStore {
    async fn reserve(
        &self,
        scope: &str,
        request: IdempotencyReservation,
        now: i64,
    ) -> Result<IdempotencyReserveOutcome, IdempotencyStoreError> {
        let mut records = self.lock();
        if let Some(held) = Self::live(&mut records, scope, now) {
            return Ok(IdempotencyReserveOutcome::Held(Box::new(held.clone())));
        }
        records.sweep(now, self.sweep_at);
        if self
            .max_entries
            .is_some_and(|max| records.by_scope.len() >= max)
        {
            return Err(IdempotencyStoreError::other(IDEMPOTENCY_STORE_FULL));
        }
        let reservation = next_reservation();
        records
            .expiries
            .insert((request.expires_at, scope.to_owned()));
        records
            .by_scope
            .insert(scope.to_owned(), request.into_record(reservation.clone()));
        Ok(IdempotencyReserveOutcome::Reserved(reservation))
    }

    async fn complete(
        &self,
        scope: &str,
        reservation: &str,
        settlement: IdempotencySettlement,
    ) -> Result<(), IdempotencyStoreError> {
        let mut records = self.lock();
        if let Some(record) = records
            .by_scope
            .get_mut(scope)
            .filter(|record| record.reservation == reservation)
        {
            match settlement {
                IdempotencySettlement::Result(result) => {
                    record.state = IdempotencyRecordState::Stored;
                    record.result = Some(*result);
                }
                IdempotencySettlement::Unknown => record.state = IdempotencyRecordState::Unknown,
            }
        }
        Ok(())
    }

    async fn release(&self, scope: &str, reservation: &str) -> Result<(), IdempotencyStoreError> {
        let mut records = self.lock();
        if records
            .by_scope
            .get(scope)
            .is_some_and(|record| record.reservation == reservation)
        {
            records.remove(scope);
        }
        Ok(())
    }

    async fn get(
        &self,
        scope: &str,
        now: i64,
    ) -> Result<Option<IdempotencyRecord>, IdempotencyStoreError> {
        let mut records = self.lock();
        Ok(Self::live(&mut records, scope, now).cloned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(reserved_at: i64, expires_at: i64) -> IdempotencyReservation {
        IdempotencyReservation {
            digest: "d".to_owned(),
            reserved_at,
            expires_at,
            lease_ends_at: reserved_at + 10,
        }
    }

    #[tokio::test]
    async fn a_quiet_insert_after_a_peak_sweeps_only_expired_keys() {
        let store = InMemoryIdempotencyStore::with_sweep_at(4);
        for n in 0..10 {
            store
                .reserve(&n.to_string(), request(0, 100), 0)
                .await
                .unwrap();
        }
        store.reserve("live", request(0, 200), 0).await.unwrap();
        store.reserve("new", request(200, 500), 200).await.unwrap();
        assert_eq!(store.len(), 2);
        for key in ["live", "new"] {
            assert!(store.get(key, 200).await.unwrap().is_some());
        }
    }

    #[tokio::test]
    async fn a_capped_store_refuses_a_new_key_and_answers_the_ones_it_holds() {
        let store = InMemoryIdempotencyStore::new().with_max_entries(2);
        let Ok(IdempotencyReserveOutcome::Reserved(first)) =
            store.reserve("a", request(0, 100), 0).await
        else {
            panic!("the first key is reserved");
        };
        assert!(store.reserve("b", request(0, 200), 0).await.is_ok());
        assert_eq!(
            store.reserve("c", request(50, 150), 50).await,
            Err(IdempotencyStoreError::other(IDEMPOTENCY_STORE_FULL))
        );
        assert_eq!(store.len(), 2);
        // A held key is still reported, so a repeat is answered rather than run.
        assert!(matches!(
            store.reserve("a", request(50, 150), 50).await,
            Ok(IdempotencyReserveOutcome::Held(_))
        ));
        // Releasing frees a place.
        store.release("a", &first).await.unwrap();
        assert!(matches!(
            store.reserve("c", request(50, 300), 50).await,
            Ok(IdempotencyReserveOutcome::Reserved(_))
        ));
        // An expired record does not count: "b" expires at 200.
        assert!(matches!(
            store.reserve("d", request(201, 301), 201).await,
            Ok(IdempotencyReserveOutcome::Reserved(_))
        ));
        assert_eq!(store.len(), 2);
    }

    #[test]
    fn a_cap_of_zero_is_one() {
        let store = InMemoryIdempotencyStore::new().with_max_entries(0);
        assert_eq!(store.max_entries, Some(1));
    }
}
