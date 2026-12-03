//! Backup verification helpers on [`PostgresKeyring`]: conditional `last_verified_at` commit
//! under `umbel_keyring.state FOR UPDATE` and consistent `REPEATABLE READ` live inventory
//! snapshotting (`verify_pg_keyring_dump` / `verify_pg_keyring_pool`).

use std::collections::HashSet;
use std::sync::Arc;

use sha2::{Digest, Sha256};
use umbel_store::StoreError;

use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::pg_migrate::{KEYRING_SCHEMA, VersionState, read_keyring_version_state};
use crate::keyring::pg_state_authority::AUTHORITY_REBIND_LOCK;
use crate::keyring::postgres::{PostgresKeyring, epoch_key_aad, long_lived_aad};
use crate::keyring::verify::ct_eq_32;
use crate::keyring::{StateBindingSnapshot, VerifiedBackupSnapshot};
use crate::keyservice::{KeyHandle, KeyService, KeyServiceError, KeyState};
use crate::tx::{AdvisoryNamespace, TxMode, advisory_lock_key, begin_write_tx};

/// Returns `true` if a live `pending_key_destructions` row (`kind` in `root` / `root_alloc`)
/// still requires backup coverage: either `destroyed_at` is unset/negative (including the `-1`
/// `root_alloc` sentinel), or the HSM does not yet confirm `KeyState::Destroyed` (or `KeyNotFound`
/// for a `root_alloc` intent that never created an HSM object).
fn pending_root_requires_coverage(
    key_service: &dyn KeyService,
    handle: &str,
    kind: &str,
    destroyed_at: Option<i64>,
) -> Result<bool, StoreError> {
    if destroyed_at.is_none_or(|ts| ts < 0) {
        return Ok(true);
    }
    let parsed = KeyHandle::parse(handle).map_err(|e| e.to_store_error())?;
    match key_service.state(&parsed) {
        Ok(KeyState::Destroyed) => Ok(false),
        Err(KeyServiceError::KeyDestroyed(_)) if kind == "root_alloc" => Ok(false),
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_store_error()),
    }
}

impl PostgresKeyring {
    /// Conditionally commit `last_verified_at` under `umbel_keyring.state FOR UPDATE`, verifying
    /// that `root_key_handle`, `generation`, every live epoch key, every live long-lived key,
    /// every unfinished root destruction, and every retired/destroyed period key still match
    /// `snapshot` and no required destruction record was lost during the state write.
    pub(super) fn record_backup_verified_if_current_impl(
        &self,
        verified_at_ms: i64,
        snapshot: &VerifiedBackupSnapshot,
    ) -> Result<(), StoreError> {
        let Some(expected_root) = snapshot.expected_root_handle.clone() else {
            return Err(StoreError::Invalid(
                "postgres backup verification snapshot is missing expected root_key_handle"
                    .to_owned(),
            ));
        };
        let Some(expected_generation) = snapshot.expected_generation else {
            return Err(StoreError::Invalid(
                "postgres backup verification snapshot is missing expected generation".to_owned(),
            ));
        };
        let expected_gen_i64 = i64::try_from(expected_generation)
            .map_err(|_| StoreError::Corrupt("expected_generation exceeds i64".to_owned()))?;
        let verified_epochs = snapshot.verified_epochs.clone();
        let verified_epoch_digests = snapshot.verified_epoch_digests.clone();
        let verified_ll = snapshot.verified_long_lived.clone();
        let verified_ll_digests = snapshot.verified_long_lived_digests.clone();
        let verified_pending_roots = snapshot.verified_pending_roots.clone();
        let verified_pending_periods = snapshot.verified_pending_periods.clone();
        let expected_move_reservation = snapshot.expected_move_reservation.clone();
        let verified_state_binding = snapshot.verified_state_binding.clone();
        let ks = Arc::clone(self.key_service());
        let pool = self.pool().inner().clone();
        let now = self.now_ms();
        self.pool().runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;

            // Acquire shared migration (`KEYRING_SCHEMA`), authority-rebind, and
            // `"umbel_keyring:root"` advisory locks, followed by a table-level `SHARE` lock on
            // `umbel_keyring.state_binding`, in canonical order in their own statements BEFORE
            // reading `schema_version` / `move_verification_status()` / `state_binding` and BEFORE
            // locking `umbel_keyring.state FOR UPDATE`. Taking the shared migration lock outermost
            // prevents DDL lock-order deadlocks with concurrent `migrate_keyring` (`store-init`),
            // and in `READ COMMITTED`, waiting on these locks in separate statements guarantees
            // that subsequent reads start with a fresh snapshot AFTER any concurrent migration,
            // `@state` rebind, direct runtime-role `state_binding` `INSERT` or `UPDATE` (D238),
            // `move_reserve` / `move_seal` / `move_mark_cleaning` / `move_release_*`, root
            // rotation, host-key rotation, or epoch/long-lived writer commits — and prevents any
            // concurrent `state_binding` `INSERT`/`UPDATE` from committing before
            // `last_verified_at` commits — while preserving canonical
            // `KEYRING_SCHEMA -> AUTHORITY_REBIND_LOCK -> umbel_keyring:root -> umbel_keyring.state_binding -> umbel_keyring.state`
            // lock order.
            let (mk1, mk2) = advisory_lock_key(AdvisoryNamespace::Migration, KEYRING_SCHEMA);
            tx.execute(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&mk1, &mk2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let (rk1, rk2) = advisory_lock_key(AdvisoryNamespace::Migration, AUTHORITY_REBIND_LOCK);
            tx.execute(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&rk1, &rk2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let (root_k1, root_k2) =
                advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
            tx.execute(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&root_k1, &root_k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute("SELECT umbel_keyring.lock_state_binding_shared()", &[])
                .await
                .map_err(|e| map_pg_error(&e))?;

            let live_move_reservation: Option<String> =
                match read_keyring_version_state(&tx).await? {
                    VersionState::Version(v) if v >= 3 => tx
                        .query_one("SELECT umbel_keyring.move_verification_status()", &[])
                        .await
                        .map_err(|e| crate::keyring::pg_move_keys::map_move_fn_pg_error(&e))?
                        .get(0),
                    _ => None,
                };
            if live_move_reservation != expected_move_reservation {
                return Err(StoreError::Conflict {
                    current: Some(
                        "live keyring move reservation state changed since backup verification; take and verify a fresh keyring backup"
                            .to_owned(),
                    ),
                });
            }

            // Serialize against concurrent root rotation, host-key rotation, and epoch/long-lived
            // inventory writers on the single state row.
            let state_row = tx
                .query_opt(
                    "SELECT root_key_handle, generation FROM umbel_keyring.state \
                     WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| StoreError::Corrupt("missing umbel_keyring.state row".to_owned()))?;
            let live_root: String = state_row.get(0);
            let live_gen_i64: i64 = state_row.get(1);
            let live_gen = u64::try_from(live_gen_i64)
                .map_err(|_| StoreError::Corrupt("negative keyring generation".to_owned()))?;
            if live_root != expected_root {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "live keyring root key rotated to `{live_root}` (backup verified under `{expected_root}`); take and verify a fresh keyring backup"
                    )),
                });
            }
            if live_gen != expected_generation {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "live keyring generation advanced to {live_gen} (backup verified at generation {expected_generation}); take and verify a fresh keyring backup"
                    )),
                });
            }

            // Verify live epoch keys bidirectionally and check unwrapped key-material digests.
            let ep_rows = tx
                .query(
                    "SELECT e.backend_id, e.schema_name, e.epoch, e.period_id, e.wrapped_key, p.key_handle \
                     FROM umbel_keyring.epoch_keys e \
                     JOIN umbel_keyring.period_keys p \
                       ON p.backend_id OPERATOR(pg_catalog.=) e.backend_id \
                      AND p.period_id OPERATOR(pg_catalog.=) e.period_id \
                     WHERE e.state IN ('created', 'current', 'retired')",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut seen_epochs = HashSet::with_capacity(ep_rows.len());
            for row in ep_rows {
                let backend_id: String = row.get(0);
                let schema_name: String = row.get(1);
                let ep_i64: i64 = row.get(2);
                let epoch = u64::try_from(ep_i64)
                    .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
                let p_i64: i64 = row.get(3);
                let period_id = u64::try_from(p_i64)
                    .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
                let wrapped: Vec<u8> = row.get(4);
                let p_handle_raw: String = row.get(5);
                let identity = (backend_id.clone(), schema_name.clone(), epoch);
                if !verified_epochs.contains(&identity) {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "live keyring now contains unverified epoch ({backend_id}, {schema_name}, {epoch}); take and verify a fresh keyring backup"
                        )),
                    });
                }
                if let Some(expected_digest) = verified_epoch_digests.get(&identity) {
                    let p_handle =
                        KeyHandle::parse(p_handle_raw).map_err(|e| e.to_store_error())?;
                    let aad = epoch_key_aad(&backend_id, &schema_name, epoch, period_id);
                    let plain = ks
                        .unwrap(&p_handle, &wrapped, &aad)
                        .map_err(|e| e.to_store_error())?;
                    let live_digest: [u8; 32] = Sha256::digest(*plain).into();
                    if !ct_eq_32(&live_digest, expected_digest) {
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "live keyring epoch ({backend_id}, {schema_name}, {epoch}) key material changed since backup verification; take and verify a fresh keyring backup"
                            )),
                        });
                    }
                }
                seen_epochs.insert(identity);
            }
            for (backend_id, schema_name, epoch) in &verified_epochs {
                if !seen_epochs.contains(&(backend_id.clone(), schema_name.clone(), *epoch)) {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "verified epoch ({backend_id}, {schema_name}, {epoch}) is missing from live keyring; take and verify a fresh keyring backup"
                        )),
                    });
                }
            }

            // Verify live long-lived keys bidirectionally (name, version, active root, digest).
            let ll_rows = tx
                .query(
                    "SELECT name, version, root_key_handle, wrapped_key \
                     FROM umbel_keyring.long_lived_keys",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut seen_ll = HashSet::with_capacity(ll_rows.len());
            for row in ll_rows {
                let name: String = row.get(0);
                let ver_i64: i64 = row.get(1);
                let version = u64::try_from(ver_i64).map_err(|_| {
                    StoreError::Corrupt("negative long-lived key version".to_owned())
                })?;
                let row_root: String = row.get(2);
                let wrapped: Vec<u8> = row.get(3);
                if row_root != expected_root || verified_ll.get(&name).copied() != Some(version) {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "live keyring long-lived key `{name}` (v{version}) changed since backup verification; take and verify a fresh keyring backup"
                        )),
                    });
                }
                if let Some(expected_digest) = verified_ll_digests.get(&name) {
                    let r_handle = KeyHandle::parse(row_root).map_err(|e| e.to_store_error())?;
                    let aad = long_lived_aad(&name, version);
                    let plain = ks
                        .unwrap(&r_handle, &wrapped, &aad)
                        .map_err(|e| e.to_store_error())?;
                    let live_digest: [u8; 32] = Sha256::digest(*plain).into();
                    if !ct_eq_32(&live_digest, expected_digest) {
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "live keyring long-lived key `{name}` material changed since backup verification; take and verify a fresh keyring backup"
                            )),
                        });
                    }
                }
                seen_ll.insert(name);
            }
            for name in verified_ll.keys() {
                if !seen_ll.contains(name) {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "live keyring long-lived key `{name}` is missing after backup verification; take and verify a fresh keyring backup"
                        )),
                    });
                }
            }

            // Verify live `umbel_keyring.state_binding` still matches the verified backup under
            // the shared authority-rebind lock so an omitted binding or stale fence cannot stamp.
            let live_state_binding = tx
                .query_opt(
                    "SELECT state_system_identifier, state_database, state_endpoint, \
                            state_timeline_id, fence_seq, fence_nonce, bound_at \
                     FROM umbel_keyring.state_binding WHERE id OPERATOR(pg_catalog.=) 1",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .map(|row| StateBindingSnapshot {
                    state_system_identifier: row.get(0),
                    state_database: row.get(1),
                    state_endpoint: row.get(2),
                    state_timeline_id: row.get(3),
                    fence_seq: row.get(4),
                    fence_nonce: row.get(5),
                    bound_at: row.get(6),
                });
            if live_state_binding != verified_state_binding {
                return Err(StoreError::Conflict {
                    current: Some(
                        "live keyring umbel_keyring.state_binding changed since backup verification; take and verify a fresh keyring backup"
                            .to_owned(),
                    ),
                });
            }

            // Verify every unfinished pending root destruction is covered by the verified copy,
            // and refuse stamping while any unresolved `root_alloc` intent is live.
            let pd_rows = tx
                .query(
                    "SELECT key_handle, kind, destroyed_at \
                     FROM umbel_keyring.pending_key_destructions \
                     WHERE kind IN ('root', 'root_alloc')",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in pd_rows {
                let handle: String = row.get(0);
                let kind: String = row.get(1);
                let destroyed_at: Option<i64> = row.get(2);
                if pending_root_requires_coverage(ks.as_ref(), &handle, &kind, destroyed_at)? {
                    if kind == "root_alloc" {
                        return Err(StoreError::Conflict {
                            current: Some(
                                "live keyring has an unresolved `root_alloc` allocation intent; wait for root rotation to settle and verify a fresh keyring backup"
                                    .to_owned(),
                            ),
                        });
                    }
                    if !verified_pending_roots.contains(&handle) {
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "live keyring has unfinished pending root destruction `{handle}` not covered by verified backup; take and verify a fresh keyring backup"
                            )),
                        });
                    }
                }
            }

            // Verify every retired (`destroying` / `destroyed`) period key is covered by the copy
            // and refuse stamping while any `creating` period allocation is in flight.
            let pp_rows = tx
                .query(
                    "SELECT backend_id, period_id, key_handle, state \
                     FROM umbel_keyring.period_keys \
                     WHERE state IN ('creating', 'destroying', 'destroyed')",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in pp_rows {
                let backend_id: String = row.get(0);
                let p_i64: i64 = row.get(1);
                let period_id = u64::try_from(p_i64)
                    .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
                let handle: String = row.get(2);
                let state: String = row.get(3);
                if state == "creating" {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "live keyring has an unresolved `creating` period allocation ({backend_id}, {period_id}); wait for it to settle and verify a fresh keyring backup"
                        )),
                    });
                }
                let key = (backend_id.clone(), period_id, handle);
                if !verified_pending_periods.contains(&key) {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "live keyring has `{state}` period ({backend_id}, {period_id}) not covered with matching lifecycle in verified backup; take and verify a fresh keyring backup"
                        )),
                    });
                }
            }

            let updated = tx
                .execute(
                    "UPDATE umbel_keyring.state SET last_verified_at = $1, updated_at = $2 \
                     WHERE id OPERATOR(pg_catalog.=) 1 \
                       AND root_key_handle OPERATOR(pg_catalog.=) $3 \
                       AND generation OPERATOR(pg_catalog.=) $4",
                    &[&verified_at_ms, &now, &expected_root, &expected_gen_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            if updated != 1 {
                return Err(StoreError::Conflict {
                    current: Some(
                        "live keyring state changed while recording backup verification; take and verify a fresh keyring backup"
                            .to_owned(),
                    ),
                });
            }

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    /// Read a consistent `REPEATABLE READ` snapshot of the live keyring's epoch lifecycle states,
    /// retired/destroying period handles, and retired/unfinished root destruction records, used by
    /// backup verification (`verify_pg_keyring_dump` and `verify_pg_keyring_pool`).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Corrupt`].
    pub fn live_verify_context(&self) -> Result<crate::keyring::LivePgVerifyContext, StoreError> {
        let pool = self.pool().inner().clone();
        let ks = Arc::clone(self.key_service());
        self.pool().runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx =
                crate::tx::begin_read_tx(&mut client, &crate::tx::TxAccess::Admin, true).await?;
            // Acquire the shared `"umbel_keyring:root"` advisory lock BEFORE reading
            // `umbel_keyring.schema_version` (and before `move_verification_status()`, which also
            // takes the same shared root lock) so `migrate_keyring_tx` (`KEYRING_SCHEMA ->
            // umbel_keyring:root -> keyring tables`) cannot deadlock on `schema_version`.
            let (rk1, rk2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
            tx.execute(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&rk1, &rk2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let live_move_reservation = match read_keyring_version_state(&tx).await? {
                VersionState::Version(v) if v >= 3 => tx
                    .query_one("SELECT umbel_keyring.move_verification_status()", &[])
                    .await
                    .map_err(|e| crate::keyring::pg_move_keys::map_move_fn_pg_error(&e))?
                    .get(0),
                _ => None,
            };
            let mut ctx = crate::keyring::LivePgVerifyContext {
                live_move_reservation,
                ..Default::default()
            };

            let ep_rows = tx
                .query(
                    "SELECT e.backend_id, e.schema_name, e.epoch, e.period_id, e.state, \
                            e.retired_at, e.wrapped_key, p.key_handle \
                     FROM umbel_keyring.epoch_keys e \
                     JOIN umbel_keyring.period_keys p \
                       ON p.backend_id OPERATOR(pg_catalog.=) e.backend_id \
                      AND p.period_id OPERATOR(pg_catalog.=) e.period_id",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in ep_rows {
                let backend_id: String = row.get(0);
                let schema_name: String = row.get(1);
                let ep_i64: i64 = row.get(2);
                let epoch = u64::try_from(ep_i64)
                    .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
                let p_i64: i64 = row.get(3);
                let period_id = u64::try_from(p_i64)
                    .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
                let state_str: String = row.get(4);
                let state = crate::keyring::EpochState::parse(&state_str)?;
                let retired_at: Option<i64> = row.get(5);
                let wrapped: Vec<u8> = row.get(6);
                let p_handle_raw: String = row.get(7);
                let p_handle = KeyHandle::parse(p_handle_raw).map_err(|e| e.to_store_error())?;
                let aad = epoch_key_aad(&backend_id, &schema_name, epoch, period_id);
                let plain = ks
                    .unwrap(&p_handle, &wrapped, &aad)
                    .map_err(|e| e.to_store_error())?;
                let digest: [u8; 32] = Sha256::digest(*plain).into();
                ctx.live_epochs.insert(
                    (backend_id, schema_name, epoch),
                    (state, retired_at, digest),
                );
            }

            let ll_rows = tx
                .query(
                    "SELECT name, version, root_key_handle, wrapped_key \
                     FROM umbel_keyring.long_lived_keys",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in ll_rows {
                let name: String = row.get(0);
                let ver_i64: i64 = row.get(1);
                let version = u64::try_from(ver_i64).map_err(|_| {
                    StoreError::Corrupt("negative long-lived key version".to_owned())
                })?;
                let r_handle_raw: String = row.get(2);
                let wrapped: Vec<u8> = row.get(3);
                let r_handle = KeyHandle::parse(r_handle_raw).map_err(|e| e.to_store_error())?;
                let aad = long_lived_aad(&name, version);
                let plain = ks
                    .unwrap(&r_handle, &wrapped, &aad)
                    .map_err(|e| e.to_store_error())?;
                let digest: [u8; 32] = Sha256::digest(*plain).into();
                ctx.live_long_lived_digests.insert(name, digest);
            }

            let p_rows = tx
                .query(
                    "SELECT backend_id, period_id, key_handle, state \
                     FROM umbel_keyring.period_keys \
                     WHERE state IN ('creating', 'destroying', 'destroyed')",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in p_rows {
                let backend_id: String = row.get(0);
                let p_i64: i64 = row.get(1);
                let period_id = u64::try_from(p_i64)
                    .map_err(|_| StoreError::Corrupt("negative period_id".to_owned()))?;
                let handle: String = row.get(2);
                let p_state: String = row.get(3);
                if p_state == "creating" {
                    ctx.live_creating_periods
                        .insert((backend_id, period_id), handle);
                } else {
                    ctx.live_retired_periods
                        .insert((backend_id, period_id), handle);
                }
            }

            let pd_rows = tx
                .query(
                    "SELECT key_handle, kind, destroyed_at \
                     FROM umbel_keyring.pending_key_destructions \
                     WHERE kind IN ('root', 'root_alloc')",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in pd_rows {
                let handle: String = row.get(0);
                let kind: String = row.get(1);
                let destroyed_at: Option<i64> = row.get(2);
                if pending_root_requires_coverage(ks.as_ref(), &handle, &kind, destroyed_at)? {
                    ctx.live_unfinished_roots.insert(handle.clone());
                }
                ctx.live_retired_roots.insert(handle);
            }

            let sys_row = tx
                .query_one(
                    "SELECT system_identifier::text FROM pg_catalog.pg_control_system()",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let live_sys_id = sys_row.get::<_, String>(0).trim().to_owned();
            if live_sys_id.is_empty() {
                return Err(StoreError::Corrupt(
                    "live keyring cluster returned an empty system_identifier".to_owned(),
                ));
            }
            ctx.live_system_identifier = Some(live_sys_id);

            ctx.live_state_binding = tx
                .query_opt(
                    "SELECT state_system_identifier, state_database, state_endpoint, \
                            state_timeline_id, fence_seq, fence_nonce, bound_at \
                     FROM umbel_keyring.state_binding WHERE id OPERATOR(pg_catalog.=) 1",
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .map(|row| StateBindingSnapshot {
                    state_system_identifier: row.get(0),
                    state_database: row.get(1),
                    state_endpoint: row.get(2),
                    state_timeline_id: row.get(3),
                    fence_seq: row.get(4),
                    fence_nonce: row.get(5),
                    bound_at: row.get(6),
                });

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(ctx)
        })
    }

    /// Replay ONLY root-key pending destructions and `'root_alloc'` intents from
    /// `umbel_keyring.pending_key_destructions` (never touching `period_keys`, so root-rotation
    /// preflight never replays `@state` period destruction without its authority fence).
    pub(super) fn resume_root_pending_destructions(&self) -> Result<usize, StoreError> {
        let pending_roots: Vec<(KeyHandle, String, Option<i64>)> = {
            let pool = self.pool().inner().clone();
            self.pool().runtime().block_on(async move {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                let tx =
                    crate::tx::begin_read_tx(&mut client, &crate::tx::TxAccess::Rotation, false)
                        .await?;
                let rows = tx
                    .query(
                        "SELECT key_handle, kind, destroyed_at \
                         FROM umbel_keyring.pending_key_destructions",
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    let h_raw: String = r.get(0);
                    let kind: String = r.get(1);
                    let destroyed_at: Option<i64> = r.get(2);
                    out.push((
                        KeyHandle::parse(h_raw).map_err(|e| e.to_store_error())?,
                        kind,
                        destroyed_at,
                    ));
                }
                Ok(out)
            })?
        };
        let mut finished = 0usize;
        for (handle, kind, destroyed_at) in pending_roots {
            if !handle
                .as_str()
                .starts_with(crate::keyring::pg_migrate::ROOT_KEY_PREFIX)
            {
                return Err(StoreError::Corrupt(format!(
                    "refusing to destroy non-root handle `{handle}` from pending_key_destructions"
                )));
            }
            if destroyed_at.is_some_and(|ts| ts >= 0) {
                let hsm_state = self
                    .key_service()
                    .state(&handle)
                    .map_err(|e| e.to_store_error())?;
                if hsm_state == KeyState::Destroyed {
                    continue;
                }
            }
            if kind == "root_alloc" {
                if self.destroy_root_alloc_if_unheld(&handle)? {
                    finished += 1;
                }
                continue;
            }
            self.ensure_not_active_root(&handle)?;
            let outcome = self
                .key_service()
                .destroy(&handle)
                .map_err(|e| e.to_store_error())?;
            if outcome.state == KeyState::Destroyed {
                self.mark_pending_destruction_done(&handle, outcome.destroyed_at_ms)?;
                finished += 1;
            }
        }
        Ok(finished)
    }
}
