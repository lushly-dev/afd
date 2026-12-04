//! Bounded-retry read-only and transaction-guarded `@state` authority fence verification
//! against `umbel_keyring.state_binding` (#4101, Astra B1 + B2 + B5).

use std::future::Future;
use std::net::IpAddr;
use std::time::{Duration, Instant};

use umbel_store::StoreError;

use crate::connect::PgDedicatedConnection;
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{
    StateAuthorityProof, StatePrimaryIdentity, checkout_pool_before, parse_fence_mismatch_seqs,
    verify_state_authority_fence_pg_bounded,
};
use crate::tx::{AdvisoryNamespace, TxAccess, advisory_lock_key, begin_read_tx};

use super::PgStateContext;
use super::authority::{
    map_heartbeat_authority_err, probe_state_primary_identity_tx, read_authority_fence_tx,
};
use super::rotation_lookups::verify_prod_state_schema;

/// Maximum number of content-fence read + keyring verification attempts when another host is
/// concurrently advancing `@state`'s writer fence (#4101).
pub(super) const MAX_FENCE_VERIFY_ATTEMPTS: usize = 8;
/// Total elapsed wall-clock budget for bounded authority-fence verification retries before
/// returning retryable [`StoreError::Busy`] (#4101).
pub(super) const MAX_FENCE_VERIFY_DURATION: Duration = Duration::from_secs(2);
const FENCE_VERIFY_BACKOFF_BASE_MS: u64 = 5;
const FENCE_VERIFY_BACKOFF_MAX_MS: u64 = 50;

pub(super) type AuthorityFenceTuple = (u64, String, Option<String>);

pub(super) fn is_keyring_ahead_fence_mismatch(err: &StoreError) -> bool {
    parse_fence_mismatch_seqs(err)
        .is_some_and(|(keyring_seq, content_seq)| keyring_seq > content_seq)
}

/// Return `true` iff `next` reflects forward progress of `@state`'s `authority:fence` from `prev`
/// by another host's Phase-1 pending-nonce reservation, Phase-3 promotion, or same-primary rebind.
pub(super) fn authority_fence_progressed(
    prev: &AuthorityFenceTuple,
    next: &AuthorityFenceTuple,
) -> bool {
    let (prev_seq, prev_nonce, prev_pending) = prev;
    let (next_seq, next_nonce, next_pending) = next;
    if next_seq > prev_seq {
        return true;
    }
    *next_seq == *prev_seq
        && next_nonce == prev_nonce
        && prev_pending.as_deref().is_none_or(str::is_empty)
        && next_pending.as_deref().is_some_and(|p| !p.is_empty())
}

/// Return the remaining wall-clock budget before `deadline`, or `None` once expired.
pub(super) fn remaining_fence_budget(deadline: Instant) -> Option<Duration> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        None
    } else {
        Some(remaining)
    }
}

/// Compute the sleep duration before the next bounded retry after `attempt` failed against a
/// keyring-ahead fence mismatch and `@state`'s fence progressed. Returns `None` once the attempt
/// count or total elapsed budget is exhausted (callers then return retryable [`StoreError::Busy`]).
pub(super) fn fence_retry_delay(attempt: usize, elapsed: Duration) -> Option<Duration> {
    if attempt >= MAX_FENCE_VERIFY_ATTEMPTS || elapsed >= MAX_FENCE_VERIFY_DURATION {
        return None;
    }
    if attempt <= 1 {
        return Some(Duration::ZERO);
    }
    let shift = u32::try_from((attempt - 2).min(4)).unwrap_or(4);
    let delay_ms = (FENCE_VERIFY_BACKOFF_BASE_MS << shift).min(FENCE_VERIFY_BACKOFF_MAX_MS);
    let remaining = MAX_FENCE_VERIFY_DURATION.saturating_sub(elapsed);
    if remaining.is_zero() {
        None
    } else {
        Some(Duration::from_millis(delay_ms).min(remaining))
    }
}

async fn read_required_authority_fence_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    deadline: Option<Instant>,
) -> Result<AuthorityFenceTuple, StoreError> {
    read_authority_fence_tx(tx, ctx, false, deadline)
        .await?
        .ok_or_else(|| {
            StoreError::Invalid(
                "@state is missing its `authority:fence` marker; run `umbel store init` first"
                    .to_owned(),
            )
        })
}

/// Verify `@state`'s authoritative primary identity and `authority:fence` directly inside the
/// caller's already-open `READ COMMITTED` `@state` transaction `tx`, returning the bound
/// [`StateAuthorityProof`] verified against `umbel_keyring.state_binding` (Astra B1 + B2).
///
/// Callers holding `{s}:deployment-instances` SHARED or EXCLUSIVE in `READ COMMITTED` read
/// `authority:fence` after acquiring the lock, so concurrent Phase-1/Phase-3 advances are already
/// visible on the first read (#4101). As defense-in-depth (and for callers that verify without
/// holding `{s}:deployment-instances`), if a keyring-ahead mismatch occurs and re-reading
/// `authority:fence` shows forward progress, this helper retries with bounded attempts and a
/// bounded wall-clock budget (enforced across keyring pool checkouts and lock waits), returning
/// retryable [`StoreError::Busy`] if contention outlasts the budget while immediately refusing
/// genuine stale restores with the existing [`StoreError::Conflict`].
pub(super) async fn verify_authority_fence_on_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
) -> Result<StateAuthorityProof, StoreError> {
    verify_prod_state_schema(ctx)?;
    let primary = probe_state_primary_identity_tx(tx, ctx, dedicated_peer_ip).await?;
    if let Some(expected) = ctx.bound_primary()
        && *expected != primary
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "@state primary identity changed after pool binding (bound {}:{}, observed {}:{}); close this pool and restart",
                expected.system_identifier,
                expected.timeline_id,
                primary.system_identifier,
                primary.timeline_id,
            )),
        });
    }
    verify_authority_fence_loop_on_tx(tx, ctx, &primary).await
}

async fn verify_authority_fence_loop_on_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    primary: &StatePrimaryIdentity,
) -> Result<StateAuthorityProof, StoreError> {
    let mut fence = read_required_authority_fence_tx(tx, ctx, None).await?;
    let mut retry_started: Option<Instant> = None;
    let mut attempt = 0usize;
    loop {
        attempt += 1;
        let retry_deadline = retry_started.map(|s| s + MAX_FENCE_VERIFY_DURATION);
        if let Some(dl) = retry_deadline
            && remaining_fence_budget(dl).is_none()
        {
            tracing::warn!(
                attempt,
                content_seq = fence.0,
                "@state authority fence verification retry budget exhausted; returning retryable Busy"
            );
            return Err(StoreError::Busy);
        }
        let (cur_seq, cur_nonce, pending_nonce) = &fence;
        let res = match (retry_deadline, ctx.keyring().pg_pool()) {
            (Some(dl), Some(kr_pool)) => ctx.keyring_call(|| {
                verify_state_authority_fence_pg_bounded(
                    kr_pool,
                    primary,
                    *cur_seq,
                    cur_nonce,
                    pending_nonce.as_deref(),
                    Some(dl),
                )
            }),
            _ => ctx.keyring_call(|| {
                ctx.keyring().verify_state_authority_fence(
                    primary,
                    *cur_seq,
                    cur_nonce,
                    pending_nonce.as_deref(),
                )
            }),
        };
        match res {
            Ok(proof) => return Ok(proof),
            Err(err) => {
                if !is_keyring_ahead_fence_mismatch(&err) {
                    return Err(err);
                }
                let started = *retry_started.get_or_insert_with(Instant::now);
                let deadline = started + MAX_FENCE_VERIFY_DURATION;
                if remaining_fence_budget(deadline).is_none() {
                    tracing::warn!(
                        attempt,
                        content_seq = fence.0,
                        "@state authority fence verification budget elapsed before re-read; returning retryable Busy"
                    );
                    return Err(StoreError::Busy);
                }
                let refreshed = read_required_authority_fence_tx(tx, ctx, Some(deadline)).await?;
                if !authority_fence_progressed(&fence, &refreshed) {
                    return Err(err);
                }
                let Some(delay) = fence_retry_delay(attempt, started.elapsed()) else {
                    tracing::warn!(
                        attempt,
                        prev_seq = fence.0,
                        refreshed_seq = refreshed.0,
                        "@state authority fence verification retries exhausted under concurrent advances; returning retryable Busy"
                    );
                    return Err(StoreError::Busy);
                };
                if delay.is_zero() {
                    fence = refreshed;
                } else {
                    tokio::time::sleep(delay).await;
                    if remaining_fence_budget(deadline).is_none() {
                        return Err(StoreError::Busy);
                    }
                    fence = read_required_authority_fence_tx(tx, ctx, Some(deadline)).await?;
                }
            }
        }
    }
}

pub(crate) async fn verify_readonly_on_client(
    client: &mut tokio_postgres::Client,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
) -> Result<StateAuthorityProof, StoreError> {
    verify_prod_state_schema(ctx)?;
    let s = ctx.schema().as_str();
    let tx = begin_read_tx(client, &TxAccess::Admin, false).await?;
    let (k1, k2) = advisory_lock_key(
        AdvisoryNamespace::StateOp,
        &format!("{s}:deployment-instances"),
    );
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    let proof = verify_authority_fence_on_tx(&tx, ctx, dedicated_peer_ip).await?;
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(proof)
}

/// Read-only verification of `@state`'s `authority:fence` against `umbel_keyring.state_binding`
/// on a fresh dedicated connection (using that connection's own TCP peer IP; Class 2).
pub(crate) fn verify_authority_fence_readonly_impl(
    ctx: &PgStateContext,
) -> Result<StateAuthorityProof, StoreError> {
    let conn = ctx.pool().connect_dedicated()?;
    verify_authority_fence_readonly_on(ctx, &conn)
}

/// Open a dedicated connection to `@state`, verify its `authority:fence` against
/// `umbel_keyring.state_binding`, and return that SAME verified connection so callers (such as
/// `list_retired_before` preview) read metadata directly from the verified primary with zero
/// failover window.
pub(crate) fn connect_verified_authoritative_state_connection(
    ctx: &PgStateContext,
) -> Result<PgDedicatedConnection, StoreError> {
    let conn = ctx.pool().connect_dedicated()?;
    verify_authority_fence_readonly_on(ctx, &conn)?;
    Ok(conn)
}

pub(crate) fn verify_authority_fence_readonly_on(
    ctx: &PgStateContext,
    conn: &PgDedicatedConnection,
) -> Result<StateAuthorityProof, StoreError> {
    umbel_store::blocking::check()?;
    verify_prod_state_schema(ctx)?;
    let ctx_bg = ctx.clone();
    let peer_ip = conn.peer_ip();
    conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        verify_readonly_on_client(&mut client, &ctx_bg, peer_ip).await
    })
}

/// Commit a `@state` lease transaction (`register_instance` or `heartbeat_instance`) ONLY while
/// holding `"umbel_keyring:authority-rebind"` SHARED and `"umbel_keyring:root"` SHARED inside an
/// open pooled keyring transaction that verified `umbel_keyring.state_binding` against the primary
/// identity probed directly ON `state_tx` (the exact connection committing the lease write!),
/// closing any cross-connection promotion or failover race window (Astra B1 + B5).
///
/// Reads and authenticates `authority:fence` BEFORE checking out the keyring pool slot (and drops
/// the keyring connection before any retry re-read) so a cold epoch-key cache on a 1-slot keyring
/// pool never waits on itself (#4101).
///
/// Strict lock order: `{s}:deployment-instances` (already held EXCLUSIVE on `state_tx`) ->
/// `"umbel_keyring:authority-rebind"` (SHARED) -> `"umbel_keyring:root"` (SHARED).
pub(super) async fn commit_state_tx_under_authority_guard<'a>(
    state_tx: tokio_postgres::Transaction<'a>,
    ctx: &PgStateContext,
    dedicated_peer_ip: Option<IpAddr>,
    check_authority: bool,
    map_authority_loss_to_invalid: bool,
    before_state_commit: impl FnOnce(),
) -> Result<(), StoreError> {
    if !check_authority {
        before_state_commit();
        state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
        return Ok(());
    }
    let map_err = |err: StoreError| {
        if map_authority_loss_to_invalid {
            map_heartbeat_authority_err(err)
        } else {
            err
        }
    };
    verify_prod_state_schema(ctx).map_err(map_err)?;
    let primary = probe_state_primary_identity_tx(&state_tx, ctx, dedicated_peer_ip)
        .await
        .map_err(map_err)?;
    if let Some(expected) = ctx.bound_primary()
        && *expected != primary
    {
        return Err(map_err(StoreError::Conflict {
            current: Some(format!(
                "@state primary identity changed after pool binding (bound {}:{}, observed {}:{}); revoking serving lease",
                expected.system_identifier,
                expected.timeline_id,
                primary.system_identifier,
                primary.timeline_id,
            )),
        }));
    }
    if let Some(kr_pool) = ctx.keyring().pg_pool() {
        let mut fence = read_required_authority_fence_tx(&state_tx, ctx, None)
            .await
            .map_err(map_err)?;
        let mut retry_started: Option<Instant> = None;
        let mut attempt = 0usize;
        let configured_ms = kr_pool.config().lock_timeout_ms();
        loop {
            attempt += 1;
            let retry_deadline = retry_started.map(|s| s + MAX_FENCE_VERIFY_DURATION);
            if let Some(dl) = retry_deadline
                && remaining_fence_budget(dl).is_none()
            {
                tracing::warn!(
                    attempt,
                    content_seq = fence.0,
                    "@state lease authority guard retry budget exhausted; returning retryable Busy"
                );
                return Err(map_err(StoreError::Busy));
            }
            let mut kr_client = if let Some(dl) = retry_deadline {
                checkout_pool_before(kr_pool, dl).await.map_err(map_err)?
            } else {
                kr_pool
                    .inner()
                    .get()
                    .await
                    .map_err(|e| map_err(map_pool_error(&e)))?
            };
            let kr_tx = begin_read_tx(&mut kr_client, &TxAccess::Admin, false)
                .await
                .map_err(map_err)?;
            let (cur_seq, cur_nonce, pending_nonce) = &fence;
            match crate::keyring::verify_state_authority_fence_tx(
                &kr_tx,
                &primary,
                *cur_seq,
                cur_nonce,
                pending_nonce.as_deref(),
                retry_deadline.map(|dl| (configured_ms, dl)),
            )
            .await
            {
                Ok(_proof) => {
                    before_state_commit();
                    state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    let _ = kr_tx.commit().await;
                    return Ok(());
                }
                Err(err) => {
                    let _ = kr_tx.rollback().await;
                    drop(kr_client);
                    if !is_keyring_ahead_fence_mismatch(&err) {
                        return Err(map_err(err));
                    }
                    let started = *retry_started.get_or_insert_with(Instant::now);
                    let deadline = started + MAX_FENCE_VERIFY_DURATION;
                    if remaining_fence_budget(deadline).is_none() {
                        return Err(map_err(StoreError::Busy));
                    }
                    let refreshed =
                        read_required_authority_fence_tx(&state_tx, ctx, Some(deadline))
                            .await
                            .map_err(map_err)?;
                    if !authority_fence_progressed(&fence, &refreshed) {
                        return Err(map_err(err));
                    }
                    let Some(delay) = fence_retry_delay(attempt, started.elapsed()) else {
                        tracing::warn!(
                            attempt,
                            prev_seq = fence.0,
                            refreshed_seq = refreshed.0,
                            "@state lease authority guard retries exhausted under concurrent advances; returning retryable Busy"
                        );
                        return Err(map_err(StoreError::Busy));
                    };
                    if delay.is_zero() {
                        fence = refreshed;
                    } else {
                        tokio::time::sleep(delay).await;
                        if remaining_fence_budget(deadline).is_none() {
                            return Err(map_err(StoreError::Busy));
                        }
                        fence = read_required_authority_fence_tx(&state_tx, ctx, Some(deadline))
                            .await
                            .map_err(map_err)?;
                    }
                }
            }
        }
    } else {
        let _proof = verify_authority_fence_loop_on_tx(&state_tx, ctx, &primary)
            .await
            .map_err(map_err)?;
        before_state_commit();
        state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    }
}

/// Run `body` and commit `state_tx` while holding the PostgreSQL keyring authority fence
/// (`umbel_keyring:authority-rebind` SHARED + `umbel_keyring:root` SHARED under `READ COMMITTED`,
/// matching `pinned_authority_proof`, and confirming `umbel_keyring.move_check_open`) whenever
/// `ctx` is bound to an active `store-move --state` attempt (B2).
///
/// For normal serving traffic (`ctx.active_move_attempt().is_none()`), runs `body` and commits
/// `state_tx` with zero keyring round trips.
///
/// Authenticates `authority:fence` BEFORE checking out the keyring pool slot (and drops the slot
/// before any retry re-read), retries the actual guarding keyring transaction on concurrent
/// advances within the bounded deadline, and compares the resulting proof against
/// `pinned_authority_proof` so a permanently superseded move always fails closed with
/// [`StoreError::Conflict`] (#4101).
pub(crate) async fn run_with_move_authority_fence<'a, T, F, Fut>(
    state_tx: tokio_postgres::Transaction<'a>,
    ctx: &PgStateContext,
    body: F,
) -> Result<T, StoreError>
where
    F: FnOnce(tokio_postgres::Transaction<'a>) -> Fut,
    Fut: Future<Output = Result<(tokio_postgres::Transaction<'a>, T), StoreError>>,
{
    let Some((move_id, attempt_token)) = ctx.active_move_attempt() else {
        let (state_tx, value) = body(state_tx).await?;
        state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
        return Ok(value);
    };
    verify_prod_state_schema(ctx)?;
    let primary = probe_state_primary_identity_tx(&state_tx, ctx, ctx.pinned_peer_ip()).await?;
    if let Some(expected) = ctx.bound_primary()
        && *expected != primary
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "@state primary identity changed after pool binding (bound {}:{}, observed {}:{}); refusing move-bound write",
                expected.system_identifier,
                expected.timeline_id,
                primary.system_identifier,
                primary.timeline_id,
            )),
        });
    }
    if let Some(kr_pool) = ctx.keyring().pg_pool() {
        let mut fence = read_required_authority_fence_tx(&state_tx, ctx, None).await?;
        let mut retry_started: Option<Instant> = None;
        let mut attempt = 0usize;
        let configured_ms = kr_pool.config().lock_timeout_ms();
        loop {
            attempt += 1;
            let retry_deadline = retry_started.map(|s| s + MAX_FENCE_VERIFY_DURATION);
            if let Some(dl) = retry_deadline
                && remaining_fence_budget(dl).is_none()
            {
                tracing::warn!(
                    attempt,
                    content_seq = fence.0,
                    "move-bound @state authority fence retry budget exhausted; returning retryable Busy"
                );
                return Err(StoreError::Busy);
            }
            let mut kr_client = if let Some(dl) = retry_deadline {
                checkout_pool_before(kr_pool, dl).await?
            } else {
                kr_pool
                    .inner()
                    .get()
                    .await
                    .map_err(|e| map_pool_error(&e))?
            };
            let kr_tx = begin_read_tx(&mut kr_client, &TxAccess::Admin, false).await?;
            let (cur_seq, cur_nonce, pending_nonce) = &fence;
            match crate::keyring::verify_state_authority_fence_tx(
                &kr_tx,
                &primary,
                *cur_seq,
                cur_nonce,
                pending_nonce.as_deref(),
                retry_deadline.map(|dl| (configured_ms, dl)),
            )
            .await
            {
                Ok(proof) => {
                    if let Some(pinned) = ctx.pinned_authority_proof()
                        && *pinned != proof
                    {
                        let _ = kr_tx.rollback().await;
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "@state authority fence advanced during move-bound write (pinned seq {}, observed seq {}); refusing commit on superseded connection",
                                pinned.fence_seq, proof.fence_seq
                            )),
                        });
                    }
                    let is_open: bool = kr_tx
                        .query_one(
                            "SELECT umbel_keyring.move_check_open($1, $2)",
                            &[&move_id, &attempt_token],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    if !is_open {
                        let _ = kr_tx.rollback().await;
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "keyring reservation for state-move `{move_id}` is no longer open for this attempt; refusing move-bound commit"
                            )),
                        });
                    }
                    let (state_tx, value) = body(state_tx).await?;
                    state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    let _ = kr_tx.commit().await;
                    return Ok(value);
                }
                Err(err) => {
                    let _ = kr_tx.rollback().await;
                    drop(kr_client);
                    if let Some((keyring_seq, _content_seq)) = parse_fence_mismatch_seqs(&err)
                        && let Some(pinned) = ctx.pinned_authority_proof()
                        && keyring_seq > pinned.fence_seq
                    {
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "@state authority fence advanced during move-bound write (pinned seq {}, observed seq {}); refusing commit on superseded connection",
                                pinned.fence_seq, keyring_seq
                            )),
                        });
                    }
                    if !is_keyring_ahead_fence_mismatch(&err) {
                        return Err(err);
                    }
                    let started = *retry_started.get_or_insert_with(Instant::now);
                    let deadline = started + MAX_FENCE_VERIFY_DURATION;
                    if remaining_fence_budget(deadline).is_none() {
                        return Err(StoreError::Busy);
                    }
                    let refreshed =
                        read_required_authority_fence_tx(&state_tx, ctx, Some(deadline)).await?;
                    if !authority_fence_progressed(&fence, &refreshed) {
                        return Err(err);
                    }
                    let Some(delay) = fence_retry_delay(attempt, started.elapsed()) else {
                        tracing::warn!(
                            attempt,
                            prev_seq = fence.0,
                            refreshed_seq = refreshed.0,
                            "move-bound @state authority fence retries exhausted under concurrent advances; returning retryable Busy"
                        );
                        return Err(StoreError::Busy);
                    };
                    if delay.is_zero() {
                        fence = refreshed;
                    } else {
                        tokio::time::sleep(delay).await;
                        if remaining_fence_budget(deadline).is_none() {
                            return Err(StoreError::Busy);
                        }
                        fence = read_required_authority_fence_tx(&state_tx, ctx, Some(deadline))
                            .await?;
                    }
                }
            }
        }
    } else {
        let proof = verify_authority_fence_loop_on_tx(&state_tx, ctx, &primary).await?;
        if let Some(pinned) = ctx.pinned_authority_proof()
            && *pinned != proof
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "@state authority fence advanced during move-bound write (pinned seq {}, observed seq {}); refusing commit",
                    pinned.fence_seq, proof.fence_seq
                )),
            });
        }
        let (state_tx, value) = body(state_tx).await?;
        state_tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(value)
    }
}

/// Commit a `@state` write transaction, holding the PostgreSQL keyring authority fence
/// (`umbel_keyring:authority-rebind` SHARED + `umbel_keyring:root` SHARED under `READ COMMITTED`)
/// across `state_tx.commit()` whenever `ctx` is bound to an active `store-move --state` attempt.
pub(crate) async fn commit_move_fenced_tx(
    state_tx: tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
) -> Result<(), StoreError> {
    run_with_move_authority_fence(state_tx, ctx, |tx| async move { Ok((tx, ())) }).await
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{
        MAX_FENCE_VERIFY_ATTEMPTS, MAX_FENCE_VERIFY_DURATION, authority_fence_progressed,
        fence_retry_delay,
    };

    #[test]
    fn authority_fence_progressed_distinguishes_advances_from_stale_or_regressed_rows() {
        let base = (5, "n5".to_owned(), None);
        let phase1 = (5, "n5".to_owned(), Some("p6".to_owned()));
        let phase3 = (6, "p6".to_owned(), None);
        let next_phase1 = (6, "p6".to_owned(), Some("p7".to_owned()));
        let different_pending = (5, "n5".to_owned(), Some("p6-other".to_owned()));
        let different_nonce = (5, "other".to_owned(), Some("p6".to_owned()));
        let regressed = (4, "n4".to_owned(), None);

        assert!(authority_fence_progressed(&base, &phase1));
        assert!(authority_fence_progressed(&base, &phase3));
        assert!(authority_fence_progressed(&phase1, &phase3));
        assert!(authority_fence_progressed(&phase1, &next_phase1));

        assert!(!authority_fence_progressed(&base, &base));
        assert!(!authority_fence_progressed(&phase1, &phase1));
        assert!(!authority_fence_progressed(&phase1, &different_pending));
        assert!(!authority_fence_progressed(&base, &different_nonce));
        assert!(!authority_fence_progressed(&base, &regressed));
    }

    #[test]
    fn fence_retry_delay_is_bounded_by_attempts_and_total_duration() {
        assert_eq!(fence_retry_delay(1, Duration::ZERO), Some(Duration::ZERO));
        assert_eq!(
            fence_retry_delay(2, Duration::from_millis(1)),
            Some(Duration::from_millis(5))
        );
        assert_eq!(
            fence_retry_delay(3, Duration::from_millis(10)),
            Some(Duration::from_millis(10))
        );
        assert_eq!(
            fence_retry_delay(MAX_FENCE_VERIFY_ATTEMPTS, Duration::ZERO),
            None
        );
        assert_eq!(fence_retry_delay(1, MAX_FENCE_VERIFY_DURATION), None);
        // Backoff is clamped to remaining budget near the deadline.
        assert_eq!(
            fence_retry_delay(4, MAX_FENCE_VERIFY_DURATION - Duration::from_millis(3)),
            Some(Duration::from_millis(3))
        );
    }
}
