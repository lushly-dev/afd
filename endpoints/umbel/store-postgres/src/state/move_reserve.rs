//! Three-phase crash-safe `store-move --state` reservation protocol (`reserve_for_state_move`):
//! 1. Phase 1 (`@state` commit BEFORE touching the keyring): durably record either the fresh
//!    `move:<id>` (`attempt_token`) on first reservation OR `pending_move_attempt_token` alongside
//!    `prev_token` on resume, under `{s}:deployment-instances` EXCLUSIVE.
//! 2. Phase 2 (`umbel_keyring` commit): insert or rotate `open:<id>:<attempt_token>` (preserving
//!    an already-sealed `sealed:` reservation on pre-receipt crash recovery).
//! 3. Phase 3 (`@state` commit on resume / pre-existing seal): promote
//!    `pending_move_attempt_token` -> `move_attempt_token`.
//!
//! Because `@state` commits the candidate token BEFORE Phase 2 commits it on the keyring, a
//! primary failover at EITHER commit boundary remains recoverable via `umbel store rebind --state`
//! without stranding the move, while unrelated failover targets still fail closed (Astra B3).

use umbel_store::StoreError;

use crate::connect::PgDedicatedConnection;
use crate::error::map_pg_error;
use crate::seal::PaddingBucket;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::authority::AuthorityPinnedConn;
use super::mirrors::DeploymentInstanceMirror;
use super::rotation::DEPLOYMENT_TABLE;
use super::rotation_rows::verify_deployment_marker_row;
use super::{PgStateContext, query_clock_ms_tx, seal_state_row, share_state_head};

fn validate_hex_attempt_token(reservation_id: &str, tok: &str) -> Result<(), StoreError> {
    if tok.len() != 32 || !tok.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(StoreError::Corrupt(format!(
            "deployment marker `{reservation_id}` has invalid sealed pending attempt token"
        )));
    }
    Ok(())
}

fn generate_attempt_token(avoid: Option<&str>) -> Result<String, StoreError> {
    let mut raw = [0u8; 16];
    for _ in 0..8 {
        crate::seal::fill_random(&mut raw)?;
        let tok = crate::seal::encode_hex(&raw);
        if avoid != Some(tok.as_str()) {
            return Ok(tok);
        }
    }
    Err(StoreError::Io(
        "failed to allocate distinct random state-move attempt token".to_owned(),
    ))
}

pub(crate) fn reserve_for_state_move_attempt_impl(
    ctx: &PgStateContext,
    move_id: &str,
) -> Result<(bool, String), StoreError> {
    reserve_for_state_move_attempt_inner(ctx, move_id, || Ok(()), |res| res, || Ok(()))
}

#[cfg(any(test, feature = "testkit"))]
pub(crate) fn reserve_for_state_move_attempt_with_phase2_hook_impl(
    ctx: &PgStateContext,
    move_id: &str,
    after_phase2: impl FnOnce() -> Result<(), StoreError>,
) -> Result<(bool, String), StoreError> {
    reserve_for_state_move_attempt_inner(ctx, move_id, || Ok(()), |res| res, after_phase2)
}

#[cfg(any(test, feature = "testkit"))]
pub(crate) fn reserve_for_state_move_attempt_with_hooks_impl(
    ctx: &PgStateContext,
    move_id: &str,
    before_phase2: impl FnOnce() -> Result<(), StoreError>,
    map_phase2_result: impl FnOnce(Result<bool, StoreError>) -> Result<bool, StoreError>,
    after_phase2: impl FnOnce() -> Result<(), StoreError>,
) -> Result<(bool, String), StoreError> {
    reserve_for_state_move_attempt_inner(
        ctx,
        move_id,
        before_phase2,
        map_phase2_result,
        after_phase2,
    )
}

fn reserve_for_state_move_attempt_inner(
    ctx: &PgStateContext,
    move_id: &str,
    before_phase2: impl FnOnce() -> Result<(), StoreError>,
    map_phase2_result: impl FnOnce(Result<bool, StoreError>) -> Result<bool, StoreError>,
    after_phase2: impl FnOnce() -> Result<(), StoreError>,
) -> Result<(bool, String), StoreError> {
    umbel_store::blocking::check()?;
    if move_id.is_empty()
        || move_id.len() > 64
        || !move_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(StoreError::invalid("invalid state move_id"));
    }
    let pinned = AuthorityPinnedConn::connect_and_advance(ctx)?;
    let sealed_marker = format!("sealed:{move_id}");
    if let Some(active) = ctx.keyring_call(|| ctx.keyring().active_host_key_move())?
        && active != move_id
        && active != sealed_marker
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "keyring is already reserved by another store-move ({active})"
            )),
        });
    }
    let move_id_owned = move_id.to_owned();
    let reservation_id = format!("move:{move_id}");
    let receipt_id = format!("move-receipt:{move_id}");
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
    let non_secret_digest = format_move_reservation_digest(&reservation_id);

    // Phase 1 (`@state` commit BEFORE touching keyring) on the pinned authority connection.
    let (resuming_ours, attempt_token, prev_token, prev_sealed_token, started_at, phase1_auth) = {
        let (reservation_id, receipt_id, non_secret_digest) = (
            reservation_id.clone(),
            receipt_id.clone(),
            non_secret_digest.clone(),
        );
        let (s, ctx_bg, pinned_p1) = (s.clone(), ctx_bg.clone(), pinned.clone());
        pinned.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let (k1, k2) = advisory_lock_key(
                AdvisoryNamespace::StateOp,
                &format!("{s}:deployment-instances"),
            );
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            let phase1_auth = pinned_p1.reverify_exact_proof_on_tx(&tx).await?;
            let (sk1, sk2) = super::rotation_rows::startup_key_load_lock_key(&s);
            let got_startup_lock: bool = tx
                .query_one(
                    "SELECT pg_catalog.pg_try_advisory_xact_lock($1, $2)",
                    &[&sk1, &sk2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            if !got_startup_lock {
                return Err(StoreError::Conflict {
                    current: Some(
                        "a shared host is currently loading host keys during startup; stop all shared hosts before running `store-move --state`"
                            .to_owned(),
                    ),
                });
            }
            let receipt_exists: bool = tx
                .query_one(
                    &format!(
                        "SELECT EXISTS (\
                             SELECT 1 FROM {s}.{DEPLOYMENT_TABLE} \
                             WHERE instance_id OPERATOR(pg_catalog.=) $1\
                         )"
                    ),
                    &[&receipt_id],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            if receipt_exists {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "state-move receipt `{receipt_id}` is already committed; resume cleanup phase instead of re-reserving copy"
                    )),
                });
            }
            let db_now = query_clock_ms_tx(&tx).await?;
            let live = super::rotation::query_live_instances_tx(
                &tx,
                &ctx_bg,
                db_now,
                super::rotation::DEFAULT_INSTANCE_LIVE_TTL_MS,
            )
            .await?;
            let mut resuming_ours = false;
            for inst in &live {
                if inst.instance_id == reservation_id {
                    resuming_ours = true;
                } else if inst.instance_id.starts_with("move:") {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "@state is reserved by another in-flight store-move ({})",
                            inst.instance_id
                        )),
                    });
                } else {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "@state has live shared instance `{}`; stop all shared hosts before running store-move --state",
                            inst.instance_id
                        )),
                    });
                }
            }
            let (prev_token, existing_pending_token, prev_sealed_token, started_at) =
                if resuming_ours {
                    let existing_row = tx
                        .query_one(
                            &format!(
                                "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                                        heartbeat_at, wrapped_key, sealed_mirror \
                                 FROM {s}.{DEPLOYMENT_TABLE} \
                                 WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
                            ),
                            &[&reservation_id],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let existing_mirror = verify_deployment_marker_row(
                        &ctx_bg,
                        &existing_row,
                        &reservation_id,
                        "0.0.0-move",
                        None,
                    )?;
                    let tok = parse_move_reservation_token(&reservation_id, &existing_mirror)?;
                    let pending = match existing_mirror.pending_move_attempt_token {
                        Some(p) => {
                            validate_hex_attempt_token(&reservation_id, &p)?;
                            if p == tok {
                                return Err(StoreError::Corrupt(format!(
                                    "deployment marker `{reservation_id}` has pending attempt token identical to active token"
                                )));
                            }
                            Some(p)
                        }
                        None => None,
                    };
                    (
                        Some(tok),
                        pending,
                        existing_mirror.sealed_keyring_token,
                        existing_mirror.started_at,
                    )
                } else {
                    for table in super::rotation_rows::STATE_MOVE_DATA_TABLES {
                        let exists: bool = tx
                            .query_one(&format!("SELECT EXISTS (SELECT 1 FROM {s}.{table})"), &[])
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .get(0);
                        if exists {
                            return Err(StoreError::Conflict {
                                current: Some(
                                    "@state schema is not empty and has no matching move reservation; target @state must be empty before running `store-move --state`"
                                        .to_owned(),
                                ),
                            });
                        }
                    }
                    (None, None, None, db_now)
                };
            // On resume, if an earlier resume already persisted `pending_move_attempt_token`
            // (and may already have rotated the keyring to it before crashing), REUSE that exact
            // pending token instead of overwriting it with a fresh token (Class 1 / Astra #3).
            let attempt_token = match existing_pending_token {
                Some(existing) => existing,
                None => generate_attempt_token(prev_token.as_deref())?,
            };
            let (active_tok, pending_tok, sealed_tok) = match prev_token {
                Some(ref prev) => (
                    prev.clone(),
                    Some(attempt_token.clone()),
                    prev_sealed_token.clone(),
                ),
                None => (attempt_token.clone(), None, None),
            };
            super::rotation::upsert_move_reservation_tx(
                &tx,
                &ctx_bg,
                head.current_epoch,
                &reservation_id,
                &non_secret_digest,
                started_at,
                db_now,
                active_tok,
                pending_tok,
                sealed_tok,
            )
            .await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok::<_, StoreError>((
                resuming_ours,
                attempt_token,
                prev_token,
                prev_sealed_token,
                started_at,
                phase1_auth,
            ))
        })?
    };

    before_phase2()?;

    // Phase 2 (`umbel_keyring` commit).
    let expected_sealed = prev_sealed_token.as_deref().or(prev_token.as_deref());
    let phase2_raw = ctx.keyring_call(|| {
        ctx.keyring().reserve_host_key_move_for_attempt_bound(
            &move_id_owned,
            &attempt_token,
            expected_sealed,
            &phase1_auth,
        )
    });
    let kr_resumed = match map_phase2_result(phase2_raw) {
        Ok(resumed) => resumed,
        Err(err) => {
            // Roll back a fresh Phase-1 row ONLY on definite keyring refusals (`Conflict` /
            // `Invalid`). Never delete `move:<id>` after an uncertain transport/availability error
            // (`Unavailable`, `Busy`, `Io`) because the keyring may have committed `open:<id>:<tok>`
            // right before the reply dropped (Class 1 / Astra #4).
            if !resuming_ours && matches!(err, StoreError::Conflict { .. } | StoreError::Invalid(_))
            {
                let _ = rollback_fresh_move_row_on(&pinned, &reservation_id, &attempt_token);
            }
            return Err(err);
        }
    };
    let stayed_sealed = kr_resumed
        && ctx
            .keyring_call(|| ctx.keyring().active_host_key_move())?
            .as_deref()
            == Some(sealed_marker.as_str());
    let next_sealed_token = if stayed_sealed {
        expected_sealed.map(str::to_owned)
    } else {
        None
    };

    after_phase2()?;

    // Phase 3 (`@state` promotion on resume or pre-existing seal) on the SAME pinned connection.
    if resuming_ours || stayed_sealed {
        let tok_final = attempt_token.clone();
        let pinned_p3 = pinned.clone();
        pinned.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let (k1, k2) = advisory_lock_key(
                AdvisoryNamespace::StateOp,
                &format!("{s}:deployment-instances"),
            );
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            let _ = pinned_p3.reverify_exact_proof_on_tx(&tx).await?;
            let db_now = query_clock_ms_tx(&tx).await?;
            let row = tx
                .query_opt(
                    &format!(
                        "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                                heartbeat_at, wrapped_key, sealed_mirror \
                         FROM {s}.{DEPLOYMENT_TABLE} \
                         WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
                    ),
                    &[&reservation_id],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| StoreError::Conflict {
                    current: Some(format!(
                        "state-move reservation `{reservation_id}` was removed concurrently"
                    )),
                })?;
            let mirror =
                verify_deployment_marker_row(&ctx_bg, &row, &reservation_id, "0.0.0-move", None)?;
            let matched = if resuming_ours {
                mirror.pending_move_attempt_token.as_deref() == Some(tok_final.as_str())
            } else {
                mirror.move_attempt_token.as_deref() == Some(tok_final.as_str())
            };
            if !matched {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "state-move reservation `{reservation_id}` was superseded concurrently"
                    )),
                });
            }
            super::rotation::upsert_move_reservation_tx(
                &tx,
                &ctx_bg,
                head.current_epoch,
                &reservation_id,
                &non_secret_digest,
                started_at,
                db_now,
                tok_final,
                None,
                next_sealed_token,
            )
            .await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok::<_, StoreError>(())
        })?;
    }
    Ok((resuming_ours || kr_resumed, attempt_token))
}

fn rollback_fresh_move_row_on(
    pinned: &AuthorityPinnedConn,
    reservation_id: &str,
    expected_token: &str,
) -> Result<(), StoreError> {
    let ctx_bg = pinned.ctx().clone();
    let s = ctx_bg.schema().as_str().to_owned();
    let (res_id, tok_chk) = (reservation_id.to_owned(), expected_token.to_owned());
    pinned.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(
            AdvisoryNamespace::StateOp,
            &format!("{s}:deployment-instances"),
        );
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        if let Some(row) = tx
            .query_opt(
                &format!(
                    "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                            heartbeat_at, wrapped_key, sealed_mirror \
                     FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
                ),
                &[&res_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        {
            let m = verify_deployment_marker_row(&ctx_bg, &row, &res_id, "0.0.0-move", None)?;
            if m.move_attempt_token.as_deref() == Some(tok_chk.as_str())
                && m.pending_move_attempt_token.is_none()
            {
                tx.execute(
                    &format!(
                        "DELETE FROM {s}.{DEPLOYMENT_TABLE} \
                         WHERE instance_id OPERATOR(pg_catalog.=) $1"
                    ),
                    &[&res_id],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

impl super::rotation::PgStateKeyAdmin {
    /// Atomically reserve `@state` for a `store-move --state` identified by `move_id`.
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database errors.
    pub fn reserve_for_state_move(&self, move_id: &str) -> Result<(bool, String), StoreError> {
        reserve_for_state_move_attempt_impl(&self.ctx, move_id)
    }

    /// Test-only hook firing between Phase 2 (keyring commit) and Phase 3 (`@state` promotion).
    #[cfg(any(test, feature = "testkit"))]
    pub fn reserve_for_state_move_with_phase2_hook(
        &self,
        move_id: &str,
        after_phase2: impl FnOnce() -> Result<(), StoreError>,
    ) -> Result<(bool, String), StoreError> {
        reserve_for_state_move_attempt_with_phase2_hook_impl(&self.ctx, move_id, after_phase2)
    }

    /// Test-only hooks firing before Phase 2, wrapping Phase 2, and after Phase 2.
    #[cfg(any(test, feature = "testkit"))]
    pub fn reserve_for_state_move_with_hooks(
        &self,
        move_id: &str,
        before_phase2: impl FnOnce() -> Result<(), StoreError>,
        map_phase2_result: impl FnOnce(Result<bool, StoreError>) -> Result<bool, StoreError>,
        after_phase2: impl FnOnce() -> Result<(), StoreError>,
    ) -> Result<(bool, String), StoreError> {
        reserve_for_state_move_attempt_with_hooks_impl(
            &self.ctx,
            move_id,
            before_phase2,
            map_phase2_result,
            after_phase2,
        )
    }

    /// Release an active `store-move --state` reservation row after verified cutover (idempotent).
    /// # Errors
    /// [`StoreError::Conflict`] if `move-receipt:<move_id>` is missing or mismatches the keyring.
    pub fn release_state_move_reservation(&self, move_id: &str) -> Result<(), StoreError> {
        super::rotation_reconcile::release_state_move_reservation_impl(&self.ctx, move_id)
    }

    /// Verify `move-receipt:<move_id>` matches `receipt_digest` and keyring authorization.
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Corrupt`] / [`StoreError::Invalid`] on mismatch.
    pub fn verify_cleanup_authorization(
        &self,
        move_id: &str,
        receipt_digest: &str,
    ) -> Result<(), StoreError> {
        super::authority::verify_cleanup_authorization_impl(
            &self.ctx,
            move_id,
            receipt_digest,
            false,
        )
    }

    /// Acquire the shared keyring cleanup serialization fence and transition `sealed:` -> `cleaning:`.
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Corrupt`] / [`StoreError::Invalid`] on mismatch.
    pub fn acquire_cleanup_fence(
        &self,
        move_id: &str,
        receipt_digest: &str,
        require_sealed: bool,
    ) -> Result<crate::keyring::KeyringCleanupFence, StoreError> {
        super::authority::acquire_cleanup_fence_impl(
            &self.ctx,
            move_id,
            receipt_digest,
            require_sealed,
        )
    }
}

/// Exclusive session-level destination lock serializing `store-move --state` (copy, verify,
/// receipt commit) against concurrent `store-move --state` or `store-move-abort --state` running
/// from any workspace copy against the same `@state` schema (Astra B2).
#[must_use = "dropping StateMoveOpLease releases the destination state-move lock"]
pub struct StateMoveOpLease {
    conn: Option<PgDedicatedConnection>,
    key: (i32, i32),
}

impl std::fmt::Debug for StateMoveOpLease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StateMoveOpLease")
            .field("active", &self.conn.is_some())
            .finish()
    }
}

impl StateMoveOpLease {
    pub(crate) fn acquire(ctx: &PgStateContext) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let conn = ctx.pool().connect_dedicated()?;
        let s = ctx.schema().as_str().to_owned();
        let key = advisory_lock_key(AdvisoryNamespace::StateOp, &format!("{s}:state-move-op"));
        let (k1, k2) = key;
        let acquired = conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            let got: bool = client
                .query_one(
                    "SELECT pg_catalog.pg_try_advisory_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            Ok(got)
        })?;
        if !acquired {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "another `store-move --state` or `store-move-abort --state` is currently operating on `{s}`; wait for it to finish and retry"
                )),
            });
        }
        Ok(Self {
            conn: Some(conn),
            key,
        })
    }

    /// Explicitly unlock the destination state-move advisory lock.
    pub fn release(mut self) {
        self.unlock_now();
    }

    fn unlock_now(&mut self) {
        if let Some(conn) = self.conn.take() {
            let (k1, k2) = self.key;
            let _ = umbel_store::blocking::in_blocking(|| {
                conn.with_client(move |client_mutex| async move {
                    let client = client_mutex.lock().await;
                    let _ = client
                        .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                        .await;
                    Ok(())
                })
            });
        }
    }
}

impl Drop for StateMoveOpLease {
    fn drop(&mut self) {
        self.unlock_now();
    }
}

/// Non-secret plaintext `config_digest` stored on a `move:<move_id>` reservation row; the secret
/// 128-bit attempt token lives exclusively inside the AEAD-sealed `DeploymentInstanceMirror`.
pub(crate) fn format_move_reservation_digest(reservation_id: &str) -> String {
    reservation_id.to_owned()
}

/// Validate and extract the 128-bit hex attempt token from an authenticated `move:<move_id>`
/// row's AEAD-sealed [`DeploymentInstanceMirror`].
pub(crate) fn parse_move_reservation_token(
    reservation_id: &str,
    mirror: &DeploymentInstanceMirror,
) -> Result<String, StoreError> {
    if mirror.config_digest != reservation_id {
        return Err(StoreError::Corrupt(format!(
            "deployment marker `{reservation_id}` has unexpected config_digest `{}`",
            mirror.config_digest
        )));
    }
    let Some(tok) = mirror.move_attempt_token.as_deref() else {
        return Err(StoreError::Corrupt(format!(
            "deployment marker `{reservation_id}` is missing its sealed attempt token"
        )));
    };
    if tok.len() != 32 || !tok.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(StoreError::Corrupt(format!(
            "deployment marker `{reservation_id}` has invalid sealed attempt token"
        )));
    }
    Ok(tok.to_owned())
}

/// Extract both the active attempt token and optional in-flight pending attempt token from an
/// authenticated `move:<move_id>` deployment mirror (B1).
pub(crate) fn parse_move_reservation_tokens(
    reservation_id: &str,
    mirror: &super::mirrors::DeploymentInstanceMirror,
) -> Result<(String, Option<String>), StoreError> {
    let active = parse_move_reservation_token(reservation_id, mirror)?;
    let pending = match mirror.pending_move_attempt_token.as_deref() {
        Some(tok) => {
            if tok.len() != 32 || !tok.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
                return Err(StoreError::Corrupt(format!(
                    "deployment marker `{reservation_id}` has invalid pending attempt token"
                )));
            }
            Some(tok.to_owned())
        }
        None => None,
    };
    Ok((active, pending))
}

/// Verify inside a write transaction that `ctx.active_move_attempt()` still owns an authenticated
/// `move:<move_id>` row in `{s}.deployment_instances` at its exact random attempt token AND that
/// `move-receipt:<move_id>` has NOT yet been committed.
pub(crate) async fn assert_active_move_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
) -> Result<(), StoreError> {
    let Some((move_id, expected_token)) = ctx.active_move_attempt() else {
        return Ok(());
    };
    if expected_token.is_empty() {
        return Err(StoreError::Conflict {
            current: Some(
                "missing state-move attempt token; bind PgStateContext with with_active_move_attempt"
                    .to_owned(),
            ),
        });
    }
    let s = ctx.schema().as_str();
    let reservation_id = format!("move:{move_id}");
    let res_row = tx
        .query_opt(
            &format!(
                "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                        heartbeat_at, wrapped_key, sealed_mirror \
                 FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR SHARE"
            ),
            &[&reservation_id],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let Some(row) = res_row else {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "missing active state-move reservation `{reservation_id}`; migration was aborted or released concurrently"
            )),
        });
    };
    let res_mirror = verify_deployment_marker_row(ctx, &row, &reservation_id, "0.0.0-move", None)?;
    let actual_token = parse_move_reservation_token(&reservation_id, &res_mirror)?;
    if actual_token != expected_token {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "state-move reservation `{reservation_id}` rotated to a newer attempt token; refusing stale import write"
            )),
        });
    }
    let receipt_id = format!("move-receipt:{move_id}");
    let receipt_exists: bool = tx
        .query_one(
            &format!(
                "SELECT EXISTS (\
                     SELECT 1 FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1\
                 )"
            ),
            &[&receipt_id],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if receipt_exists {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "state-move receipt `{receipt_id}` is already committed; refusing further import writes"
            )),
        });
    }
    Ok(())
}

/// Strict migration-only guard for destructive bulk replacement (`PgLimitStore::replace_all_for_import`,
/// `PgUsageStore::sync_seq_after_import`).
pub(crate) async fn assert_active_move_for_replace_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
) -> Result<(), StoreError> {
    if ctx.active_move_id().is_none() {
        return Err(StoreError::Conflict {
            current: Some(
                "bulk limit replacement requires a PgStateContext bound to an active store-move --state reservation"
                    .to_owned(),
            ),
        });
    }
    assert_active_move_tx(tx, ctx).await
}

/// Race-proof insert-once durable `move-receipt:<move_id>` recording on `pinned`.
pub(crate) fn record_state_move_receipt_impl(
    pinned: &super::authority::AuthorityPinnedConn,
    move_id: &str,
    expected_attempt_token: &str,
    receipt_digest: &str,
    migrated_keys: &std::collections::BTreeMap<String, String>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    if move_id.is_empty() || expected_attempt_token.is_empty() || receipt_digest.is_empty() {
        return Err(StoreError::invalid(
            "move_id, attempt_token, and receipt_digest must not be empty",
        ));
    }
    let reservation_id = format!("move:{move_id}");
    let receipt_id = format!("move-receipt:{move_id}");
    let move_id_owned = move_id.to_owned();
    let expected_token_owned = expected_attempt_token.to_owned();
    let digest = receipt_digest.to_owned();
    let keys_owned = migrated_keys.clone();
    let pinned_bg = pinned.clone();
    let ctx_bg = pinned.ctx().clone();
    let s = ctx_bg.schema().as_str().to_owned();
    pinned.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(
            AdvisoryNamespace::StateOp,
            &format!("{s}:deployment-instances"),
        );
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let head = share_state_head(&tx, ctx_bg.schema()).await?;
        let authority = pinned_bg.reverify_exact_proof_on_tx(&tx).await?;
        let res_row = tx
            .query_opt(
                &format!(
                    "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                            heartbeat_at, wrapped_key, sealed_mirror \
                     FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
                ),
                &[&reservation_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let Some(res_row) = res_row else {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "missing active state-move reservation `{reservation_id}` when committing receipt `{receipt_id}`; move may have been aborted concurrently"
                )),
            });
        };
        let res_mirror =
            verify_deployment_marker_row(&ctx_bg, &res_row, &reservation_id, "0.0.0-move", None)?;
        let actual_token = parse_move_reservation_token(&reservation_id, &res_mirror)?;
        if actual_token != expected_token_owned {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "state-move reservation `{reservation_id}` rotated to a newer attempt token; refusing stale receipt commit"
                )),
            });
        }
        let keyring_seal_token = res_mirror
            .sealed_keyring_token
            .unwrap_or_else(|| expected_token_owned.clone());
        if let Some(existing_row) = tx
            .query_opt(
                &format!(
                    "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                            heartbeat_at, wrapped_key, sealed_mirror \
                     FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
                ),
                &[&receipt_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        {
            let existing_mirror = verify_deployment_marker_row(
                &ctx_bg,
                &existing_row,
                &receipt_id,
                "state-move-receipt",
                None,
            )?;
            if existing_mirror.config_digest != digest
                || existing_mirror.migrated_keys != keys_owned
                || existing_mirror.move_attempt_token.as_deref()
                    != Some(keyring_seal_token.as_str())
            {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "state-move receipt `{receipt_id}` already exists with different digest, key inventory, or attempt token; refusing overwrite"
                    )),
                });
            }
            ctx_bg.keyring_call(|| {
                ctx_bg.keyring().seal_host_key_move_bound(
                    &move_id_owned,
                    &keyring_seal_token,
                    &keys_owned,
                    &authority,
                )
            })?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(());
        }
        ctx_bg.keyring_call(|| {
            ctx_bg.keyring().seal_host_key_move_bound(
                &move_id_owned,
                &keyring_seal_token,
                &keys_owned,
                &authority,
            )
        })?;
        let db_now = query_clock_ms_tx(&tx).await?;
        let epoch_i64 = i64::try_from(head.current_epoch)
            .map_err(|_| StoreError::Corrupt("state epoch overflow".to_owned()))?;
        let mirror = DeploymentInstanceMirror {
            instance_id: receipt_id.clone(),
            binary_version: "state-move-receipt".to_owned(),
            config_digest: digest.clone(),
            started_at: db_now,
            heartbeat_at: db_now,
            migrated_keys: keys_owned.clone(),
            move_attempt_token: Some(keyring_seal_token.clone()),
            pending_move_attempt_token: None,
            sealed_keyring_token: None,
            fence_seq: None,
            fence_nonce: None,
            pending_fence_nonce: None,
            pending_rotated_keys: std::collections::BTreeMap::new(),
            superseded_receipts: Vec::new(),
            pending_superseded_receipts: Vec::new(),
        };
        let ek = ctx_bg.epoch_key(head.current_epoch)?;
        let (wk, sm, _) = seal_state_row(
            &ek,
            head.current_epoch,
            DEPLOYMENT_TABLE,
            &receipt_id,
            &receipt_id,
            "sealed_mirror",
            &mirror,
            b"",
            PaddingBucket::Identifier,
        )?;
        let inserted = tx
            .execute(
                &format!(
                    "INSERT INTO {s}.{DEPLOYMENT_TABLE} \
                     (instance_id, epoch, binary_version, config_digest, started_at, heartbeat_at, \
                      wrapped_key, sealed_mirror) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
                     ON CONFLICT (instance_id) DO NOTHING"
                ),
                &[
                    &receipt_id,
                    &epoch_i64,
                    &"state-move-receipt",
                    &digest,
                    &db_now,
                    &db_now,
                    &wk,
                    &sm,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if inserted == 0 {
            let row = tx
                .query_one(
                    &format!(
                        "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                                heartbeat_at, wrapped_key, sealed_mirror \
                         FROM {s}.{DEPLOYMENT_TABLE} \
                         WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
                    ),
                    &[&receipt_id],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let existing_mirror = verify_deployment_marker_row(
                &ctx_bg,
                &row,
                &receipt_id,
                "state-move-receipt",
                None,
            )?;
            let existing_digest: String = row.get(3);
            if existing_digest != digest || existing_mirror.migrated_keys != keys_owned {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "@state already holds verified move-receipt `{receipt_id}` with digest `{existing_digest}`, refusing to overwrite with `{digest}`"
                    )),
                });
            }
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

pub(crate) fn verify_state_move_receipt_impl(
    ctx: &PgStateContext,
    move_id: &str,
    receipt_digest: &str,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    let receipt_id = format!("move-receipt:{move_id}");
    let expected = receipt_digest.to_owned();
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
    ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                            heartbeat_at, wrapped_key, sealed_mirror \
                     FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1"
                ),
                &[&receipt_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        let Some(r) = row else {
            return Ok(false);
        };
        let mirror =
            verify_deployment_marker_row(&ctx_bg, &r, &receipt_id, "state-move-receipt", None)?;
        Ok(mirror.config_digest == expected)
    })
}

pub(crate) fn has_verified_move_receipt_impl(
    ctx: &PgStateContext,
    move_id: &str,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    if move_id.is_empty() {
        return Err(StoreError::invalid("move_id must not be empty"));
    }
    let receipt_id = format!("move-receipt:{move_id}");
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
    ctx.pool().runtime().block_on(async move {
        let mut client = ctx_bg.checkout_client().await?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                            heartbeat_at, wrapped_key, sealed_mirror \
                     FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1"
                ),
                &[&receipt_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if let Some(ref r) = row {
            verify_deployment_marker_row(&ctx_bg, r, &receipt_id, "state-move-receipt", None)?;
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(row.is_some())
    })
}

pub(crate) fn release_state_move_reservation_impl(
    ctx: &PgStateContext,
    move_id: &str,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let move_id_owned = move_id.to_owned();
    let reservation_id = format!("move:{move_id}");
    let receipt_id = format!("move-receipt:{move_id}");
    let conn = ctx.pool().connect_dedicated()?;
    let peer_ip = conn.peer_ip();
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
    conn.with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(
            AdvisoryNamespace::StateOp,
            &format!("{s}:deployment-instances"),
        );
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let rcpt_row = tx
            .query_opt(
                &format!(
                    "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                            heartbeat_at, wrapped_key, sealed_mirror \
                     FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1"
                ),
                &[&receipt_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let Some(rcpt_row) = rcpt_row else {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "missing verified move-receipt `{receipt_id}`; use `store-move-abort --state` to cancel an unverified migration"
                )),
            });
        };
        let rcpt_mirror =
            verify_deployment_marker_row(&ctx_bg, &rcpt_row, &receipt_id, "state-move-receipt", None)?;
        let receipt_token = rcpt_mirror.move_attempt_token.ok_or_else(|| {
            StoreError::Corrupt(format!(
                "move-receipt `{receipt_id}` is missing its sealed attempt token"
            ))
        })?;
        let authority =
            super::authority::verify_authority_fence_on_tx(&tx, &ctx_bg, peer_ip).await?;
        let proof =
            crate::keyring::VerifiedReceiptReleaseProof::new(move_id_owned, receipt_token, authority);
        ctx_bg.keyring_call(|| ctx_bg.keyring().release_host_key_move_for_receipt(&proof))?;
        tx.execute(
            &format!(
                "DELETE FROM {s}.{DEPLOYMENT_TABLE} \
                 WHERE instance_id OPERATOR(pg_catalog.=) $1"
            ),
            &[&reservation_id],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}
