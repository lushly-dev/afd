//! The shared epoch-retry loop of the PostgreSQL backend (the one exception is
//! `meta::query_row_epoch_for_certify`, which keeps its own 6-attempt lookup-key-only loop).
//!
//! Every space operation preloads the epoch keys `head.live_epochs` names before it takes a
//! transaction, because keyring I/O must never run while a row lock or a pinned snapshot is
//! held. A rotation can add an epoch between that preload and the transaction, so an attempt
//! that finds an epoch it holds no key for gives up its transaction, the keys are loaded outside
//! it, and the operation runs again: at most [`MAX_EPOCH_RETRIES`] times, then
//! [`StoreError::Busy`]. [`PgSpaceContext::retry_epochs_with`] is that loop;
//! [`PgSpaceContext::with_epoch_tx`] wraps it around the two common
//! transaction shapes, a space write and a read snapshot ([`TxPlan`]).

use std::future::Future;
use std::pin::Pin;

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::error::map_pool_error;
use crate::seal::KEY_BYTES;
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext};
use crate::tx::{HeadRow, TxAccess, TxMode, begin_read_tx, check_readable_head};

/// The keys that authenticate an `mv:` move record (`ATTEST_KEY` and the space lookup).
pub(crate) type MoveAuthKeys = (zeroize::Zeroizing<[u8; KEY_BYTES]>, Vec<u8>);

/// Why an attempt asks to run again.
pub(crate) enum Retry {
    /// `head.live_epochs` (or `head.current_epoch`) names epochs whose keys are not loaded.
    Epochs(Vec<u64>),
    /// The head names an `mv:` move record and the move-auth keys are not loaded.
    MoveAuth,
}

/// Which of the head's epochs an attempt must hold keys for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EpochNeed {
    /// Every epoch in `head.live_epochs`.
    Live,
    /// `head.current_epoch` first, then every epoch in `head.live_epochs`.
    LiveAndCurrent,
}

/// How a read attempt reads the head after it opens its snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HeadRead {
    /// [`check_readable_head`] alone.
    Plain,
    /// [`PgSpaceContext::check_readable_head_auth`]: also authenticates an `mv:` move record.
    Auth,
}

/// A check on the head that runs before the missing-epoch check (for example
/// `require_provisioned`).
pub(crate) type HeadCheck = fn(&HeadRow) -> Result<(), StoreError>;

fn any_head(_: &HeadRow) -> Result<(), StoreError> {
    Ok(())
}

/// How [`PgSpaceContext::with_epoch_tx`] opens each attempt's transaction.
#[derive(Debug, Clone)]
enum TxOpen {
    /// [`PgSpaceContext::begin_space_write_tx`] in this mode (`head FOR UPDATE`).
    Write(TxMode),
    /// A `REPEATABLE READ READ ONLY` transaction declared with this access, the head read so.
    Read(TxAccess, HeadRead),
}

/// The transaction an epoch-retried operation runs in, and what it checks on the head.
#[derive(Debug, Clone)]
pub(crate) struct TxPlan {
    open: TxOpen,
    need: EpochNeed,
    check: HeadCheck,
}

impl TxPlan {
    /// A space write transaction in `mode` that needs the keys `need` names.
    pub(crate) fn write(mode: TxMode, need: EpochNeed) -> Self {
        Self {
            open: TxOpen::Write(mode),
            need,
            check: any_head,
        }
    }

    /// A read snapshot declared with `access`, the head read as `head`; it needs the keys of
    /// every live epoch.
    pub(crate) fn read(access: TxAccess, head: HeadRead) -> Self {
        Self {
            open: TxOpen::Read(access, head),
            need: EpochNeed::Live,
            check: any_head,
        }
    }

    /// Run `check` on the head before the missing-epoch check.
    pub(crate) fn check(self, check: HeadCheck) -> Self {
        Self { check, ..self }
    }
}

/// The epochs `need` asks for that `keys` does not hold, in the order they should be loaded.
pub(crate) fn missing_epochs(head: &HeadRow, keys: &EpochKeyMap, need: EpochNeed) -> Vec<u64> {
    let mut missing = Vec::new();
    if need == EpochNeed::LiveAndCurrent && !keys.contains_key(&head.current_epoch) {
        missing.push(head.current_epoch);
    }
    for &ep in &head.live_epochs {
        if !keys.contains_key(&ep) && !missing.contains(&ep) {
            missing.push(ep);
        }
    }
    missing
}

/// The body of a transaction attempt: it owns the transaction (and so decides whether to commit
/// it) and borrows the epoch keys loaded for this attempt.
pub(crate) type TxBody<'a, T> = Pin<Box<dyn Future<Output = Result<T, StoreError>> + Send + 'a>>;

impl PgSpaceContext {
    /// The epoch-retry loop: run `attempt` with the keys loaded so far, load what it reports
    /// missing (outside any transaction), and run it again, at most `attempts` times; then
    /// [`StoreError::Busy`].
    ///
    /// `move_auth` holds the move-auth keys; an attempt that answers [`Retry::MoveAuth`] has them
    /// loaded before the next one.
    pub(crate) fn retry_epochs_with<T>(
        &self,
        attempts: usize,
        keys: &mut EpochKeyMap,
        move_auth: &mut Option<MoveAuthKeys>,
        mut attempt: impl FnMut(
            &EpochKeyMap,
            Option<&MoveAuthKeys>,
        ) -> Result<Result<T, Retry>, StoreError>,
    ) -> Result<T, StoreError> {
        for _ in 0..attempts {
            match attempt(keys, move_auth.as_ref())? {
                Ok(value) => return Ok(value),
                Err(Retry::Epochs(missing)) => self.ensure_epochs_loaded(keys, &missing)?,
                Err(Retry::MoveAuth) => *move_auth = Some(self.load_move_auth_keys()?),
            }
        }
        Err(StoreError::Busy)
    }

    /// [`Self::retry_epochs_with`] for an attempt that only reports missing epochs, at most
    /// [`MAX_EPOCH_RETRIES`] times.
    pub(crate) fn retry_epochs<T>(
        &self,
        keys: &mut EpochKeyMap,
        mut attempt: impl FnMut(&EpochKeyMap) -> Result<Result<T, Vec<u64>>, StoreError>,
    ) -> Result<T, StoreError> {
        self.retry_epochs_with(MAX_EPOCH_RETRIES, keys, &mut None, |keys, _| {
            Ok(attempt(keys)?.map_err(Retry::Epochs))
        })
    }

    /// Run `body` in the transaction `plan` opens, retrying while the head names epochs the plan
    /// needs that `keys` does not hold (the plan's check runs on the head first), at most
    /// [`MAX_EPOCH_RETRIES`] times; then [`StoreError::Busy`]. `body` runs at most once, so it
    /// may consume what it captures; it owns the transaction and commits it.
    pub(crate) fn with_epoch_tx<T, F>(
        &self,
        plan: TxPlan,
        keys: &mut EpochKeyMap,
        body: F,
    ) -> Result<T, StoreError>
    where
        F: for<'a> FnOnce(Transaction<'a>, HeadRow, &'a EpochKeyMap) -> TxBody<'a, T>
            + Send
            + 'static,
        T: Send + 'static,
    {
        let mut body = body;
        for _ in 0..MAX_EPOCH_RETRIES {
            let pool = self.pool.inner().clone();
            let ctx = self.clone();
            let attempt_keys = keys.clone();
            let plan = plan.clone();
            // An attempt that finds epochs missing hands `body` back for the next one.
            let outcome = self.pool.runtime().block_on(async move {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                let (tx, head) = match &plan.open {
                    TxOpen::Write(mode) => ctx.begin_space_write_tx(&mut client, *mode).await?,
                    TxOpen::Read(access, read) => {
                        let tx = begin_read_tx(&mut client, access, true).await?;
                        let head = match read {
                            HeadRead::Plain => check_readable_head(&tx, &ctx.schema).await?,
                            HeadRead::Auth => ctx.check_readable_head_auth(&tx).await?,
                        };
                        (tx, head)
                    }
                };
                (plan.check)(&head)?;
                let missing = missing_epochs(&head, &attempt_keys, plan.need);
                if !missing.is_empty() {
                    return Ok(Err((missing, body)));
                }
                body(tx, head, &attempt_keys).await.map(Ok)
            })?;
            match outcome {
                Ok(value) => return Ok(value),
                Err((missing, returned)) => {
                    body = returned;
                    self.ensure_epochs_loaded(keys, &missing)?;
                }
            }
        }
        Err(StoreError::Busy)
    }
}
