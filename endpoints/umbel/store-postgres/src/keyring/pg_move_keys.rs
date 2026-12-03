//! PostgreSQL keyring state-move sealing, admin abort cleanup, backup verification, and
//! certification key cleanup helpers (split out of `pg_long_lived.rs`).

use std::collections::HashSet;
use std::sync::Arc;

use umbel_store::StoreError;

use crate::connect::{PgAdminConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyservice::{KeyService, now_ms};
use crate::seal::KEY_BYTES;
use crate::tx::{AdvisoryNamespace, TxMode, advisory_lock_key, begin_write_tx};

use super::pg_long_lived::{
    PgKeyringIdentity, assemble_extended_tx, query_keyring_identity_tx, unwrap_long_lived_row_tx,
};
use super::pg_state_authority::{StateAuthorityProof, assert_state_binding_proof_tx};

/// Lifecycle state of a keyring `store-move --state` reservation row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum KeyringMoveState {
    /// Active copy phase: `import_key_for_move` permitted for exact `(move_id, attempt_token)`.
    Open,
    /// Sealed pre-receipt / pre-cleanup phase: `host:*` keys frozen; never unsealed or deleted by abort.
    Sealed,
    /// Destructive local cleanup has begun: rebinding `@state` MUST prove a matching authenticated
    /// `move-receipt:<move_id>` row (never accepting a standby carrying only `move:<move_id>`;
    /// Class 3 / Astra #2).
    Cleaning,
}

/// Structurally parsed `umbel_keyring.move_reservations.move_id` entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct KeyringMoveReservation<'a> {
    pub(super) state: KeyringMoveState,
    pub(super) move_id: &'a str,
    pub(super) attempt_token: &'a str,
}

/// Validate a `store-move --state` identifier (`[A-Za-z0-9_-]{1,64}`, never containing `:`).
pub(super) fn validate_keyring_move_id(move_id: &str) -> Result<(), StoreError> {
    if move_id.is_empty()
        || move_id.len() > 64
        || !move_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(StoreError::invalid(format!(
            "invalid state move_id `{move_id}`"
        )));
    }
    Ok(())
}

/// Validate a keyring move attempt token (ASCII alphanumeric / `-` / `_`, never containing `:`).
pub(super) fn validate_keyring_attempt_token(attempt_token: &str) -> Result<(), StoreError> {
    if attempt_token.len() > 64
        || !attempt_token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(StoreError::invalid("invalid state-move attempt token"));
    }
    Ok(())
}

/// Unambiguously encode an open keyring reservation (`open:<move_id>:<attempt_token>`).
#[cfg(test)]
pub(super) fn encode_open_keyring_move(
    move_id: &str,
    attempt_token: &str,
) -> Result<String, StoreError> {
    validate_keyring_move_id(move_id)?;
    validate_keyring_attempt_token(attempt_token)?;
    Ok(format!("open:{move_id}:{attempt_token}"))
}

/// Unambiguously encode a sealed keyring reservation (`sealed:<move_id>:<attempt_token>`).
pub(super) fn encode_sealed_keyring_move(
    move_id: &str,
    attempt_token: &str,
) -> Result<String, StoreError> {
    validate_keyring_move_id(move_id)?;
    validate_keyring_attempt_token(attempt_token)?;
    if attempt_token.is_empty() {
        return Err(StoreError::invalid(
            "attempt_token must not be empty when sealing keyring reservation",
        ));
    }
    Ok(format!("sealed:{move_id}:{attempt_token}"))
}

/// Structurally parse an `umbel_keyring.move_reservations.move_id` row. Every row written by this
/// implementation starts with an explicit `open:`, `sealed:`, or `cleaning:` state tag followed by
/// `<move_id>:<attempt_token>`, so a move ID literally named `"sealed"`, `"open"`, or `"cleaning"`
/// is never ambiguous (Astra B3 + Claude I2 + Class 3). Sealed and cleaning rows require a
/// non-empty attempt token.
pub(super) fn parse_keyring_move(raw: &str) -> Result<KeyringMoveReservation<'_>, StoreError> {
    let (state, rest) = if let Some(r) = raw.strip_prefix("open:") {
        (KeyringMoveState::Open, r)
    } else if let Some(r) = raw.strip_prefix("sealed:") {
        (KeyringMoveState::Sealed, r)
    } else if let Some(r) = raw.strip_prefix("cleaning:") {
        (KeyringMoveState::Cleaning, r)
    } else {
        return Err(StoreError::Corrupt(
            "malformed keyring move_reservations entry: missing open:/sealed:/cleaning: prefix"
                .to_owned(),
        ));
    };
    let Some((move_id, attempt_token)) = rest.split_once(':') else {
        return Err(StoreError::Corrupt(
            "malformed keyring move_reservations entry: missing attempt token separator".to_owned(),
        ));
    };
    if attempt_token.contains(':') {
        return Err(StoreError::Corrupt(
            "malformed keyring move_reservations entry: unexpected extra separator".to_owned(),
        ));
    }
    validate_keyring_move_id(move_id).map_err(|_| {
        StoreError::Corrupt("malformed keyring move_reservations entry: invalid move_id".to_owned())
    })?;
    validate_keyring_attempt_token(attempt_token).map_err(|_| {
        StoreError::Corrupt(
            "malformed keyring move_reservations entry: invalid attempt token".to_owned(),
        )
    })?;
    if matches!(state, KeyringMoveState::Sealed | KeyringMoveState::Cleaning)
        && attempt_token.is_empty()
    {
        return Err(StoreError::Corrupt(
            "malformed keyring move_reservations entry: sealed/cleaning entry has empty attempt token"
                .to_owned(),
        ));
    }
    Ok(KeyringMoveReservation {
        state,
        move_id,
        attempt_token,
    })
}

/// Map PostgreSQL errors raised by `umbel_keyring.move_*` `SECURITY DEFINER` state-machine
/// functions onto structured [`StoreError`] variants (`corrupt:` -> `Corrupt`, `invalid:` ->
/// `Invalid`, all other `P0001` exceptions -> `Conflict`).
pub(super) fn map_move_fn_pg_error(error: &tokio_postgres::Error) -> StoreError {
    if let Some(db) = error.as_db_error()
        && *db.code() == tokio_postgres::error::SqlState::RAISE_EXCEPTION
    {
        let msg = db.message();
        if let Some(detail) = msg.strip_prefix("corrupt:") {
            return StoreError::Corrupt(detail.to_owned());
        }
        if let Some(detail) = msg.strip_prefix("invalid:") {
            return StoreError::Invalid(detail.to_owned());
        }
        return StoreError::Conflict {
            current: Some(msg.to_owned()),
        };
    }
    map_pg_error(error)
}

/// Format a `<state>:<move_id>` status returned by `umbel_keyring.move_status()` for error
/// messages and [`super::Keyring::active_host_key_move`] (`open:<id>` -> `<id>`, `sealed:<id>`
/// and `cleaning:<id>` preserved verbatim; never contains any attempt token).
pub(super) fn format_move_status(status: &str) -> Result<String, StoreError> {
    if let Some(id) = status.strip_prefix("open:") {
        validate_keyring_move_id(id).map_err(|_| {
            StoreError::Corrupt(
                "malformed keyring move_reservations status: invalid move_id".to_owned(),
            )
        })?;
        Ok(id.to_owned())
    } else if let Some(id) = status.strip_prefix("sealed:") {
        validate_keyring_move_id(id).map_err(|_| {
            StoreError::Corrupt(
                "malformed keyring move_reservations status: invalid move_id".to_owned(),
            )
        })?;
        Ok(format!("sealed:{id}"))
    } else if let Some(id) = status.strip_prefix("cleaning:") {
        validate_keyring_move_id(id).map_err(|_| {
            StoreError::Corrupt(
                "malformed keyring move_reservations status: invalid move_id".to_owned(),
            )
        })?;
        Ok(format!("cleaning:{id}"))
    } else {
        Err(StoreError::Corrupt(
            "malformed keyring move_reservations status".to_owned(),
        ))
    }
}

/// Format a raw `umbel_keyring.move_reservations.move_id` row for error messages without ever
/// exposing the secret attempt token (Claude I1 + Astra I1).
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn format_keyring_move_for_log(raw: &str) -> String {
    match parse_keyring_move(raw) {
        Ok(parsed) => match parsed.state {
            KeyringMoveState::Cleaning => format!("cleaning:{}", parsed.move_id),
            KeyringMoveState::Sealed => format!("sealed:{}", parsed.move_id),
            KeyringMoveState::Open => parsed.move_id.to_owned(),
        },
        Err(_) => "<malformed>".to_owned(),
    }
}

/// Atomically verify under `"umbel_keyring:root"` that `(move_id, attempt_token)` owns
/// `umbel_keyring.move_reservations` (`open:<move_id>:<attempt_token>` or already
/// `sealed:<move_id>:<attempt_token>`), that the exact set of `host:*` rows matches
/// `expected_keys` (matching SHA-256 digests and ZERO extra unlisted or surplus chunk rows), and
/// seal `move_reservations.move_id` to `sealed:<move_id>:<attempt_token>` via
/// `umbel_keyring.move_seal` so subsequent `import_key_for_move` calls are rejected throughout
/// local cleanup (Astra B1 + B2 + B3 + B4 + B5, Class B).
pub(crate) fn seal_host_key_move_pg(
    pool: &PgPool,
    key_service: &Arc<dyn KeyService>,
    move_id: &str,
    attempt_token: &str,
    expected_keys: &std::collections::BTreeMap<String, String>,
    authority: Option<&StateAuthorityProof>,
) -> Result<(), StoreError> {
    use sha2::Digest as _;

    #[cfg(not(any(test, feature = "testkit")))]
    if authority.is_none() {
        return Err(StoreError::Conflict {
            current: Some(
                "sealing a PostgreSQL keyring state-move reservation requires an authoritative @state proof"
                    .to_owned(),
            ),
        });
    }
    let _ = encode_sealed_keyring_move(move_id, attempt_token)?;
    let inner = pool.inner().clone();
    let ks = Arc::clone(key_service);
    let id = move_id.to_owned();
    let tok_owned = attempt_token.to_owned();
    let expected = expected_keys.clone();
    let auth_owned = authority.cloned();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        if let Some(ref proof) = auth_owned {
            assert_state_binding_proof_tx(&tx, proof).await?;
        }

        // Verify ownership BEFORE unwrapping/checking host:* keys: either open:<id>:<tok> or
        // already sealed/cleaning for the exact attempt (Class B state-machine check).
        let is_open: bool = tx
            .query_one(
                "SELECT umbel_keyring.move_check_open($1, $2)",
                &[&id, &tok_owned],
            )
            .await
            .map_err(|e| map_move_fn_pg_error(&e))?
            .get(0);
        if !is_open {
            // Will succeed iff already `sealed:<id>:<tok>` or `cleaning:<id>:<tok>`, else Conflict.
            tx.query_one(
                "SELECT umbel_keyring.move_check_sealed($1, $2, true)",
                &[&id, &tok_owned],
            )
            .await
            .map_err(|e| map_move_fn_pg_error(&e))?;
        }

        // First verify every listed key exists with its exact authenticated digest and derive the
        // EXACT set of required keyring rows (`host:<name>`, plus `:len` and `:p1..:pk` strictly
        // up to the authenticated key length) so surplus chunks such as `:p2` on a 48-byte key
        // cannot slip past sealing (Astra B5).
        let mut allowed_names = HashSet::new();
        for (key_name, expected_sha256) in &expected {
            let base = format!("host:{key_name}");
            let Some(first) = unwrap_long_lived_row_tx(&tx, &ks, &base)
                .await?
                .map_err(|e| e.to_store_error())?
            else {
                return Err(StoreError::Corrupt(format!(
                    "expected migrated host key `{key_name}` missing from keyring when sealing move `{id}`"
                )));
            };
            let full = assemble_extended_tx(&tx, &ks, &base, &first)
                .await?
                .map_err(|e| e.to_store_error())?;
            let actual = format!(
                "sha256:{}",
                crate::seal::encode_hex(&sha2::Sha256::digest(&full))
            );
            if actual != *expected_sha256 {
                return Err(StoreError::Corrupt(format!(
                    "host key `{key_name}` digest `{actual}` disagrees with receipt `{expected_sha256}` when sealing move `{id}`"
                )));
            }
            allowed_names.insert(base.clone());
            if full.len() > KEY_BYTES {
                allowed_names.insert(format!("{base}:len"));
                let chunk_count = (full.len() - KEY_BYTES).div_ceil(KEY_BYTES);
                for idx in 1..=chunk_count {
                    allowed_names.insert(format!("{base}:p{idx}"));
                }
            }
        }

        let rows = tx
            .query(
                "SELECT name FROM umbel_keyring.long_lived_keys \
                 WHERE pg_catalog.starts_with(name, 'host:') \
                 ORDER BY name ASC",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let row_name: String = r.get(0);
            if !allowed_names.contains(&row_name) {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "keyring holds unlisted or surplus host key row `{row_name}` outside verified receipt inventory; refusing to seal move `{id}`"
                    )),
                });
            }
        }

        tx.execute(
            "SELECT umbel_keyring.move_seal($1, $2)",
            &[&id, &tok_owned],
        )
        .await
        .map_err(|e| map_move_fn_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Admin-role cleanup for `store-move-abort --state`: verifies inside the root-locked admin
/// transaction that `keyring_admin` matches `expected_keyring` AND `umbel_keyring.state_binding`
/// matches `expected_state_db`, verifies `umbel_keyring.move_reservations` is an **open**
/// (unsealed) reservation for `move_id` (NEVER deleting `host:*` keys once `sealed:`; Astra B1),
/// deletes partially imported `host:*` keys, bumps `umbel_keyring.state.generation` if any were
/// removed, and releases the reservation.
pub(crate) fn abort_host_key_move_admin_bound(
    keyring_admin: &PgAdminConnection,
    move_id: &str,
    expected_keyring: &PgKeyringIdentity,
    authority: &StateAuthorityProof,
) -> Result<u64, StoreError> {
    validate_keyring_move_id(move_id)?;
    let id = move_id.to_owned();
    let expected = expected_keyring.clone();
    let auth_owned = authority.clone();
    let client_mutex = Arc::clone(keyring_admin.client());
    keyring_admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&k1, &k2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        let Some(actual) = query_keyring_identity_tx(&tx).await? else {
            return Err(StoreError::invalid(
                "keyring_admin database is missing `naming` key; refusing to abort host key move",
            ));
        };
        if actual != expected {
            return Err(StoreError::invalid(
                "keyring_admin does not match the PgStateContext's keyring; refusing to abort host key move",
            ));
        }
        assert_state_binding_proof_tx(&tx, &auth_owned).await?;

        let existing: Option<String> = tx
            .query_opt(
                "SELECT move_id FROM umbel_keyring.move_reservations \
                 WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .map(|r| r.get(0));

        // Once `sealed:`, host keys are frozen for cutover and NEVER deleted by abort — even if a
        // restored pre-receipt content DB backup still carries the same `move:<id>` row and token
        // (Astra B1). Genuine crashes between keyring seal and `@state` receipt commit recover
        // forward by re-running `store-move --state`.
        let existing_raw = match existing {
            Some(raw) => {
                let parsed = parse_keyring_move(&raw)?;
                if parsed.move_id != id {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "keyring is reserved by another store-move --state `{}`, not `{id}`",
                            parsed.move_id
                        )),
                    });
                }
                if matches!(
                    parsed.state,
                    KeyringMoveState::Sealed | KeyringMoveState::Cleaning
                ) {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "keyring reservation for `{id}` is sealed/cleaning for cutover; refusing to delete sealed host keys — re-run `store-move --state` to complete cutover"
                        )),
                    });
                }
                raw
            }
            None => {
                let any_host: Option<String> = tx
                    .query_opt(
                        "SELECT name FROM umbel_keyring.long_lived_keys \
                         WHERE pg_catalog.starts_with(name, 'host:') \
                         ORDER BY name ASC LIMIT 1",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .map(|r| r.get(0));
                if let Some(hk) = any_host {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "keyring holds host key `{hk}` without an active reservation for `{id}`; refusing to delete live host keys"
                        )),
                    });
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(0);
            }
        };

        let removed = tx
            .execute(
                "DELETE FROM umbel_keyring.long_lived_keys \
                 WHERE pg_catalog.starts_with(name, 'host:')",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let now = now_ms();
        let state_updated = tx
            .execute(
                "UPDATE umbel_keyring.state \
                 SET generation = generation OPERATOR(pg_catalog.+) 1, \
                     last_verified_at = NULL, updated_at = $1 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                &[&now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if state_updated != 1 {
            return Err(StoreError::Corrupt(
                "umbel_keyring.state row is missing; bootstrap keyring before mutating move_reservations"
                    .to_owned(),
            ));
        }
        tx.execute(
            "DELETE FROM umbel_keyring.move_reservations \
             WHERE id OPERATOR(pg_catalog.=) 1 \
               AND move_id OPERATOR(pg_catalog.=) $1",
            &[&existing_raw],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(removed)
    })
}

impl super::Keyring {
    /// Reserve the keyring for `store-move --state` `move_id` (test/file-keyring helper).
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn reserve_host_key_move(&self, move_id: &str) -> Result<bool, StoreError> {
        self.backend.reserve_host_key_move(move_id, "", None, None)
    }

    pub(crate) fn reserve_host_key_move_for_attempt_bound(
        &self,
        move_id: &str,
        attempt_token: &str,
        expected_sealed_token: Option<&str>,
        authority: &StateAuthorityProof,
    ) -> Result<bool, StoreError> {
        self.backend.reserve_host_key_move(
            move_id,
            attempt_token,
            expected_sealed_token,
            Some(authority),
        )
    }

    /// Return the active `store-move --state` reservation id (`None` if absent; prefixed `sealed:`
    /// or `cleaning:` when sealed/cleaning, without exposing attempt tokens).
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn active_host_key_move(&self) -> Result<Option<String>, StoreError> {
        self.backend.active_host_key_move()
    }

    /// Atomically verify `authority` against `umbel_keyring.state_binding`, inspect active move
    /// reservation status (token-redacted), and report whether any `host:*` keys exist (Astra #2).
    pub(crate) fn inspect_move_status_bound(
        &self,
        authority: &StateAuthorityProof,
    ) -> Result<(Option<String>, bool), StoreError> {
        self.backend.inspect_move_status_bound(authority)
    }

    pub(crate) fn seal_host_key_move_bound(
        &self,
        move_id: &str,
        attempt_token: &str,
        expected_keys: &std::collections::BTreeMap<String, String>,
        authority: &StateAuthorityProof,
    ) -> Result<(), StoreError> {
        self.backend
            .seal_host_key_move(move_id, attempt_token, expected_keys, Some(authority))
    }

    /// Release an **open** `store-move --state` reservation with its authenticated attempt token
    /// (refuses `sealed:`/`cleaning:`, wrong token, and refuses while `host:*` keys exist on PG).
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn release_host_key_move(
        &self,
        move_id: &str,
        expected_open_token: &str,
    ) -> Result<(), StoreError> {
        let _ =
            self.backend
                .release_host_key_move(move_id, false, expected_open_token, None, None)?;
        Ok(())
    }

    pub(crate) fn release_host_key_move_for_receipt(
        &self,
        proof: &super::VerifiedReceiptReleaseProof,
    ) -> Result<(), StoreError> {
        self.backend.release_sealed_host_key_move(proof)
    }

    pub(crate) fn verify_cleanup_authorization(
        &self,
        proof: &super::VerifiedReceiptReleaseProof,
        require_sealed: bool,
    ) -> Result<(), StoreError> {
        self.backend
            .verify_cleanup_authorization(proof, require_sealed)
    }

    pub(crate) fn acquire_cleanup_fence(
        &self,
        proof: &super::VerifiedReceiptReleaseProof,
        require_sealed: bool,
    ) -> Result<super::KeyringCleanupFence, StoreError> {
        self.backend.acquire_cleanup_fence(proof, require_sealed)
    }

    /// Release an open `store-move --state` reservation with its authenticated attempt token only
    /// if no `host:*` keys exist.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn release_host_key_move_if_empty(
        &self,
        move_id: &str,
        expected_open_token: &str,
    ) -> Result<bool, StoreError> {
        self.backend
            .release_host_key_move(move_id, true, expected_open_token, None, None)
    }

    pub(crate) fn release_host_key_move_if_empty_bound(
        &self,
        move_id: &str,
        expected_open_token: &str,
        alt_expected_open_token: Option<&str>,
        authority: &StateAuthorityProof,
    ) -> Result<bool, StoreError> {
        self.backend.release_host_key_move(
            move_id,
            true,
            expected_open_token,
            alt_expected_open_token,
            Some(authority),
        )
    }

    /// Return the PostgreSQL keyring's cluster/database and `naming` row identity (`None` for
    /// non-PostgreSQL keyrings).
    ///
    /// # Errors
    /// [`StoreError`] on database error.
    pub(crate) fn ensure_epoch_key_in_allocation_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: super::PeriodAllocation,
        authority: &StateAuthorityProof,
    ) -> Result<(crate::seal::EpochKey, u64), StoreError> {
        self.ensure_epoch_key_in_allocation_bound_detailed(
            backend_id,
            schema_name,
            epoch,
            allocation,
            authority,
        )
        .map(|o| (o.key, o.period_id))
        .map_err(|e| e.error)
    }

    pub(crate) fn ensure_epoch_key_in_allocation_bound_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: super::PeriodAllocation,
        authority: &StateAuthorityProof,
    ) -> Result<super::EpochAllocOutcome, super::EpochAllocError> {
        let gen_before = self
            .cache
            .maybe_refresh(self.backend.as_ref())
            .map_err(|error| super::EpochAllocError {
                commit_unknown: false,
                allocated: false,
                intent_recorded: false,
                metadata_recovered: false,
                cleanup_failed: false,
                orphaned_handle: None,
                cleanup_error: None,
                error,
            })?;
        let outcome = self.backend.ensure_epoch_key_in_allocation_bound_detailed(
            backend_id,
            schema_name,
            epoch,
            allocation,
            authority,
        )?;
        self.cache.insert_epoch(
            backend_id,
            schema_name,
            epoch,
            outcome.key.clone(),
            gen_before,
        );
        self.notify_reaper();
        Ok(outcome)
    }

    pub(crate) fn mark_epoch_current_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        authority: &StateAuthorityProof,
    ) -> Result<(), StoreError> {
        self.backend
            .mark_epoch_current_bound(backend_id, schema_name, epoch, authority)
    }

    pub(crate) fn mark_epoch_retired_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        authority: &StateAuthorityProof,
    ) -> Result<(), StoreError> {
        self.backend
            .mark_epoch_retired_bound(backend_id, schema_name, epoch, authority)
    }

    pub(crate) fn destroy_epoch_key_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        authority: &StateAuthorityProof,
    ) -> Result<u64, StoreError> {
        let new_gen =
            self.backend
                .destroy_epoch_key_bound(backend_id, schema_name, epoch, authority)?;
        self.cache.evict_epoch(backend_id, schema_name, epoch);
        let _ = self.cache.force_refresh(self.backend.as_ref());
        self.notify_reaper();
        Ok(new_gen)
    }

    pub(crate) fn pg_pool(&self) -> Option<&crate::connect::PgPool> {
        self.backend.pg_pool()
    }

    pub(crate) fn claim_state_binding(
        &self,
        primary: &super::StatePrimaryIdentity,
        initial_nonce: &str,
    ) -> Result<(), StoreError> {
        self.backend.claim_state_binding(primary, initial_nonce)
    }

    pub(crate) fn advance_state_authority_fence(
        &self,
        primary: &super::StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        pending_nonce: &str,
    ) -> Result<StateAuthorityProof, StoreError> {
        self.backend
            .advance_state_authority_fence(primary, cur_seq, cur_nonce, pending_nonce)
    }

    pub(crate) fn verify_state_authority_fence(
        &self,
        primary: &super::StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        pending_nonce: Option<&str>,
    ) -> Result<StateAuthorityProof, StoreError> {
        self.backend
            .verify_state_authority_fence(primary, cur_seq, cur_nonce, pending_nonce)
    }

    /// Return the PostgreSQL keyring's cluster/database and `naming` row identity, or `None` for
    /// non-PostgreSQL keyrings.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn pg_naming_key_fingerprint(&self) -> Result<Option<PgKeyringIdentity>, StoreError> {
        self.backend.pg_naming_key_fingerprint()
    }
}

#[cfg(test)]
mod tests {
    use umbel_store::StoreError;

    use super::{
        KeyringMoveReservation, KeyringMoveState, encode_open_keyring_move,
        encode_sealed_keyring_move, format_keyring_move_for_log, parse_keyring_move,
    };

    #[test]
    fn parse_keyring_move_rejects_empty_sealed_token_and_accepts_empty_open_token() {
        let err = parse_keyring_move("sealed:m:").expect_err("sealed entry with empty token");
        assert!(matches!(err, StoreError::Corrupt(_)), "got {err:?}");

        let open_empty = parse_keyring_move("open:m:").expect("open entry with empty token");
        assert_eq!(
            open_empty,
            KeyringMoveReservation {
                state: KeyringMoveState::Open,
                move_id: "m",
                attempt_token: "",
            }
        );

        // Literal move IDs named "sealed" or "open" must never be ambiguous.
        let literal_sealed = encode_open_keyring_move("sealed", "tok123").expect("encode open");
        assert_eq!(literal_sealed, "open:sealed:tok123");
        assert_eq!(
            parse_keyring_move(&literal_sealed).expect("parse open:sealed"),
            KeyringMoveReservation {
                state: KeyringMoveState::Open,
                move_id: "sealed",
                attempt_token: "tok123",
            }
        );
        let sealed_row = encode_sealed_keyring_move("open", "tok456").expect("encode sealed");
        assert_eq!(sealed_row, "sealed:open:tok456");
        assert_eq!(
            parse_keyring_move(&sealed_row).expect("parse sealed:open"),
            KeyringMoveReservation {
                state: KeyringMoveState::Sealed,
                move_id: "open",
                attempt_token: "tok456",
            }
        );

        assert!(matches!(
            parse_keyring_move("legacy-no-tag"),
            Err(StoreError::Corrupt(_))
        ));
        assert!(matches!(
            parse_keyring_move("open:m:tok:extra"),
            Err(StoreError::Corrupt(_))
        ));
    }

    #[test]
    fn format_keyring_move_for_log_redacts_tokens_and_malformed_rows() {
        let sealed = format_keyring_move_for_log("sealed:m:secret99token");
        assert_eq!(sealed, "sealed:m");
        assert!(!sealed.contains("secret99token"));

        let open = format_keyring_move_for_log("open:m:secret99token");
        assert_eq!(open, "m");
        assert!(!open.contains("secret99token"));

        assert_eq!(format_keyring_move_for_log("sealed:m:"), "<malformed>");
        assert_eq!(
            format_keyring_move_for_log("bogus:secret99token"),
            "<malformed>"
        );
    }
}
