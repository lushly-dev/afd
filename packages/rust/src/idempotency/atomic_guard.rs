//! The guard of an atomic batch's idempotency key (`spec/atomic-batch.md`, A13): one record per
//! caller and key, in the idempotency step's store, that refuses a repeat of a batch whose
//! rollback began.
//!
//! A batch dropped while it runs leaves its guard unsettled: a repeat is told it is in progress
//! until the lease ends, then that its outcome is unknown (S7).

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use super::step::{deadline_after, scope_of, IdempotencyStep};
use super::{rolled_back_key_error, IdempotencySettlement};
use crate::commands::CommandContext;
use crate::errors::CommandError;
use crate::result::failure;

/// The command name the guard is kept under, which no command can take.
const GUARD_COMMAND: &str = "afd-batch";

/// The digest of every guard. It covers no entry on purpose: a spent key refuses every atomic
/// batch the caller sends under it, because its entries' records stay under the same key.
const GUARD_DIGEST: &str = "atomic";

struct State {
    /// The reservation the batch holds: `None` once settled, and when an earlier batch holds the key.
    reservation: Option<String>,
    /// Whether the batch is the caller's the key was reserved for: `None` until a call shows it.
    own: Option<bool>,
}

/// The key of one running batch: held by it, or by an earlier batch when it has an `answer`.
pub(crate) struct AtomicGuard {
    step: Arc<IdempotencyStep>,
    scope: String,
    principal: String,
    answer: Option<Box<CommandError>>,
    /// Whether this batch made the reservation, also once it is settled.
    reserved: bool,
    state: Mutex<State>,
}

impl std::fmt::Debug for AtomicGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The scope holds the caller's key and identity.
        f.debug_struct("AtomicGuard").finish_non_exhaustive()
    }
}

impl AtomicGuard {
    /// Reserve the key of an atomic batch for its caller (A13). Answers `None`, for a batch that
    /// runs without a guard, when it carries no valid key, runs as an MCP task (S11), or comes from
    /// a caller the host cannot identify (S3).
    ///
    /// The caller is the one `context` names before any middleware runs, and middleware may still
    /// name another. So the first call to get past middleware decides whether this was the caller's
    /// batch, and a repeat is refused there, before that call's handler ([`Self::check_caller`]).
    pub(crate) async fn reserve(
        step: Arc<IdempotencyStep>,
        context: &CommandContext,
        timeout_ms: Option<f64>,
    ) -> Option<Arc<Self>> {
        let call_key = super::key::resolve(context);
        let key = call_key.key()?;
        if context.server().task_progress.is_some() {
            return None;
        }
        let principal = step.principal(context).ok()?;
        let scope = scope_of(&principal, GUARD_COMMAND, &format!("{key}:atomic"));
        // A float cast saturates, so no timeout is too long.
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let deadline = timeout_ms.map(|timeout| deadline_after(step.now(), timeout.ceil() as u64));
        // The batch's own records are made after this one and live for `ttl_ms`, so twice that
        // outlives them all for as long as the batch runs for less than `ttl_ms` (S8).
        let ttl_ms = step.ttl_ms.saturating_mul(2);
        let (reservation, answer) = match step.begin(&scope, GUARD_DIGEST, deadline, ttl_ms).await {
            Ok(reservation) => (Some(reservation), None),
            Err(answer) => {
                let error = answer.error.unwrap_or_else(rolled_back_key_error);
                (None, Some(Box::new(error)))
            }
        };
        Some(Arc::new(Self {
            step,
            scope,
            principal,
            answer,
            reserved: reservation.is_some(),
            state: Mutex::new(State {
                reservation,
                own: None,
            }),
        }))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Take the first of the batch's calls to get past middleware as whose batch it is, and answer
    /// why the batch is refused. The key's record says nothing about another caller's batch, so
    /// that one is not refused, and a key it reserved is released.
    pub(crate) async fn check_caller(&self, context: &CommandContext) -> Option<CommandError> {
        let first = self.state().own.is_none();
        if first {
            let own = self
                .step
                .principal(context)
                .is_ok_and(|actual| actual == self.principal);
            self.state().own = Some(own);
            if !own {
                self.settle(false).await;
            }
        }
        self.refusal()
    }

    /// Why the batch is refused, once one of its calls has shown whose batch it is. No handler of a
    /// refused batch runs.
    pub(crate) fn refusal(&self) -> Option<CommandError> {
        let own = self.state().own == Some(true);
        self.answer.as_deref().filter(|_| own).cloned()
    }

    /// Whether this batch held the key and one of its calls has shown that the key is its
    /// caller's, also once the hold has ended. Only then is a repeat under the key safe to advise
    /// (A14).
    pub(crate) fn held(&self) -> bool {
        self.reserved && self.state().own == Some(true)
    }

    /// End the hold: `spent` when an undo call was started, which refuses every repeat under the
    /// key, else release it. A store that fails is reported, and leaves the guard unsettled, which
    /// refuses a repeat too (S7).
    pub(crate) async fn settle(&self, spent: bool) {
        // Where no call got past middleware, no handler ran and nothing says whose batch this was.
        let (reservation, keep) = {
            let state = self.state();
            let Some(reservation) = state.reservation.clone() else {
                return;
            };
            (reservation, spent && state.own == Some(true))
        };
        let store = &self.step.store;
        let settled = if keep {
            let refusal = IdempotencySettlement::Result(Box::new(failure(rolled_back_key_error())));
            store.complete(&self.scope, &reservation, refusal).await
        } else {
            store.release(&self.scope, &reservation).await
        };
        if settled.is_ok() {
            self.state().reservation = None;
        }
        self.step.report(settled);
    }
}
