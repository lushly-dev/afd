//! Blind `memory-erase` (`erase_targets`, `erase`, two-person requests, dry runs) and the
//! atomic erasure outbox (`erasures_after`, `erasure_swept`) for `PgMemoryStore`.

use std::collections::{HashMap, HashSet};

use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::memory::{
    Erase, EraseDryRun, EraseOutcome, EraseRequest, EraseTarget, ForgetReceipt, MAX_FORGET_IDS,
    Millis, WalState, check_erase_ids, check_erase_owners, erase_plan, is_erase_request_id,
};
use umbel_store::outbox::{ErasureNotice, MAX_NOTICE_IDS};

use crate::error::{map_pg_error, map_pool_error};
use crate::seal::{LookupDomain, lookup_value};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, crash_point, sorted_epochs};
use crate::tx::{TxAccess, TxMode, begin_read_tx};

use super::codec::{
    DRY_RUN_REQUEST_PREFIX, ERASE_REQ_SELECT, MARKER_ERASE_TARGET, MARKER_SELECT,
    MARKER_TOMBSTONE_ERASE, MemoryErasePayload, MemoryMarkerPayload, MemoryOutboxPayload,
    OUTBOX_LOG_INSTANCE, OUTBOX_SELECT, all_epoch_lookups, erase_dry_run_matches,
    erase_dry_run_to_payload, erase_request_from_opened, lookup_epoch, notice_from_outbox,
    open_erase_request_row, open_marker_row, open_outbox_row, outbox_cursor_seq, parse_version_i64,
    plan_hash_bytes, random_dry_run_id, seal_erase_request_row, seal_outbox_row,
};
use super::erase::{ResolvedTarget, commit_erasure_in_tx};
use super::write::update_memory_rev;
use super::{PgMemoryStore, require_provisioned};

impl PgMemoryStore {
    pub(super) fn do_erase_targets(
        &self,
        owners: &[String],
        ids: Option<&[String]>,
    ) -> Result<Vec<EraseTarget>, StoreError> {
        umbel_store::blocking::check()?;
        check_erase_owners(owners)?;
        if let Some(id_list) = ids {
            check_erase_ids(id_list)?;
        }

        let hint = self.ctx.read_head_hint()?;
        require_provisioned(&hint)?;
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let owners_c = owners.to_vec();
            let ids_c = ids.map(|s| s.to_vec());
            let ctx_c = self.ctx.clone();

            let outcome: Result<Vec<EraseTarget>, Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Erase, true).await?;
                    let head = ctx_c.check_readable_head_auth(&tx).await?;
                    require_provisioned(&head)?;
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }

                    let targets = resolve_erase_plan_keyless(
                        &tx,
                        schema_c.as_str(),
                        &space_c,
                        &head.live_epochs,
                        &keys_c,
                        &owners_c,
                        ids_c.as_deref(),
                    )
                    .await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(Ok(targets))
                })?;

            match outcome {
                Ok(targets) => return Ok(targets),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_erase(&self, req: Erase) -> Result<EraseOutcome, StoreError> {
        umbel_store::blocking::check()?;
        req.check()?;

        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        require_provisioned(&hint)?;

        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let req_c = req.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<(EraseOutcome, bool), Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let (tx, head) = ctx_c
                        .begin_space_write_tx(&mut client, TxMode::Erase)
                        .await?;
                    require_provisioned(&head)?;
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }

                    let s = schema_c.as_str();
                    // If a two-person request is named, purge expired requests, check plan, and take it.
                    if let Some(req_id) = &req_c.request {
                        purge_expired_erase_in_tx(&tx, s, &space_c, &keys_c, req_c.at).await?;
                        let row = tx
                            .query_opt(
                                &format!(
                                    "SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests \
                                     WHERE request_id OPERATOR(pg_catalog.=) $1"
                                ),
                                &[req_id],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        let Some(r) = row else {
                            tx.commit().await.map_err(|e| map_pg_error(&e))?;
                            return Ok(Ok((EraseOutcome::RequestGone, false)));
                        };
                        let (mirror, payload) = open_erase_request_row(&r, &space_c, &keys_c)?;
                        let stored = erase_request_from_opened(mirror, payload)?;
                        if stored.plan != req_c.plan {
                            // A presented plan that differs from the request leaves the request intact.
                            return Ok(Ok((EraseOutcome::PlanStale, false)));
                        }
                        tx.execute(
                            &format!(
                                "DELETE FROM {s}.memory_erase_requests \
                                 WHERE request_id OPERATOR(pg_catalog.=) $1"
                            ),
                            &[req_id],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    }

                    let targets = resolve_erase_targets_in_tx(
                        &tx,
                        s,
                        &space_c,
                        &head.live_epochs,
                        &keys_c,
                        &req_c.owners,
                        req_c.ids.as_deref(),
                    )
                    .await?;
                    let plan_targets: Vec<EraseTarget> = targets
                        .iter()
                        .map(|t| EraseTarget {
                            id: t.record_id.clone(),
                            record_version: t.latest_version,
                        })
                        .collect();
                    if erase_plan(&plan_targets) != req_c.plan {
                        // Commit so any taken two-person request stays voided.
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(Ok((EraseOutcome::PlanStale, false)));
                    }

                    crash_point("erasure-before-keys");

                    if targets.is_empty() {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(Ok((
                            EraseOutcome::Erased(ForgetReceipt {
                                erased: 0,
                                ids: Vec::new(),
                                not_found: Vec::new(),
                                wal: WalState::Clean,
                            }),
                            false,
                        )));
                    }

                    let mut rev = head.memory_rev;
                    commit_erasure_in_tx(
                        &tx,
                        s,
                        &space_c,
                        &head.live_epochs,
                        head.current_epoch,
                        &keys_c,
                        &targets,
                        false,
                        req_c.at,
                        req_c.trace_id.as_deref(),
                        None,
                        MARKER_TOMBSTONE_ERASE,
                        "erase",
                        &mut rev,
                    )
                    .await?;
                    update_memory_rev(&tx, s, rev).await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;

                    let receipt = ForgetReceipt {
                        erased: targets.len() as u64,
                        ids: targets
                            .iter()
                            .take(MAX_FORGET_IDS)
                            .map(|t| t.record_id.clone())
                            .collect(),
                        not_found: Vec::new(),
                        wal: WalState::Clean,
                    };
                    Ok(Ok((EraseOutcome::Erased(receipt), true)))
                })?;

            match outcome {
                Ok((res, did_erase)) => {
                    if did_erase {
                        crash_point("forget-keys");
                    }
                    return Ok(res);
                }
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_erase_request_create(
        &self,
        req: EraseRequest,
        now: Millis,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        req.check()?;

        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        require_provisioned(&hint)?;
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let req_c = req.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<(), Vec<u64>> = self.ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let (tx, head) = ctx_c
                    .begin_space_write_tx(&mut client, TxMode::Admin)
                    .await?;
                require_provisioned(&head)?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }

                let s = schema_c.as_str();
                purge_expired_erase_in_tx(&tx, s, &space_c, &keys_c, now).await?;
                let (ek, lk) = lookup_epoch(&keys_c, head.current_epoch)?;
                let sealed = seal_erase_request_row(
                    &space_c,
                    head.current_epoch,
                    ek,
                    lk,
                    &req_c.id,
                    &req_c.target,
                    &req_c.plan,
                    req_c.at,
                    req_c.expires_at,
                    &MemoryErasePayload::Request {
                        first: req_c.first,
                        plan: req_c.plan.clone(),
                    },
                )?;
                let inserted = tx
                    .execute(
                        &format!(
                            "INSERT INTO {s}.memory_erase_requests \
                             (request_id, target_lookup, plan_hash, epoch, created_at, expires_at, \
                              wrapped_key, sealed_eraser, sealed_mirror) \
                             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) \
                             ON CONFLICT (request_id) DO NOTHING"
                        ),
                        &[
                            &sealed.request_id,
                            &sealed.target_lookup,
                            &sealed.plan_hash,
                            &sealed.epoch_i64,
                            &sealed.created_at,
                            &sealed.expires_at,
                            &sealed.wrapped_key,
                            &sealed.sealed_eraser,
                            &sealed.sealed_mirror,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if inserted != 1 {
                    return Err(StoreError::invalid("an erase request with this id exists"));
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok(()))
            })?;

            match outcome {
                Ok(()) => return Ok(()),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_erase_request(
        &self,
        id: &str,
        now: Millis,
    ) -> Result<Option<EraseRequest>, StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        if !is_erase_request_id(id) {
            // Check retired / provisioned consistency first when not frozen.
            require_provisioned(&hint)?;
            return Ok(None);
        }
        require_provisioned(&hint)?;

        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);
        let frozen = hint.frozen_move_id.is_some();

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let id_c = id.to_owned();

            let ctx_c = self.ctx.clone();
            let outcome: Result<Option<EraseRequest>, Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let s = schema_c.as_str();
                    if frozen {
                        let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                        let head = ctx_c.check_readable_head_auth(&tx).await?;
                        require_provisioned(&head)?;
                        let missing: Vec<u64> = head
                            .live_epochs
                            .iter()
                            .copied()
                            .filter(|ep| !preloaded_c.contains(ep))
                            .collect();
                        if !missing.is_empty() {
                            return Ok(Err(missing));
                        }
                        let row = tx
                            .query_opt(
                                &format!(
                                    "SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests \
                                     WHERE request_id OPERATOR(pg_catalog.=) $1 AND expires_at > $2"
                                ),
                                &[&id_c, &now],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return match row {
                            Some(r) => {
                                let (m, p) = open_erase_request_row(&r, &space_c, &keys_c)?;
                                Ok(Ok(Some(erase_request_from_opened(m, p)?)))
                            }
                            None => Ok(Ok(None)),
                        };
                    }

                    let (tx, head) = ctx_c
                        .begin_space_write_tx(&mut client, TxMode::Admin)
                        .await?;
                    require_provisioned(&head)?;
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }
                    purge_expired_erase_in_tx(&tx, s, &space_c, &keys_c, now).await?;
                    let row = tx
                        .query_opt(
                            &format!(
                                "SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests \
                                 WHERE request_id OPERATOR(pg_catalog.=) $1"
                            ),
                            &[&id_c],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    match row {
                        Some(r) => {
                            let (m, p) = open_erase_request_row(&r, &space_c, &keys_c)?;
                            Ok(Ok(Some(erase_request_from_opened(m, p)?)))
                        }
                        None => Ok(Ok(None)),
                    }
                })?;

            match outcome {
                Ok(found) => return Ok(found),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_erase_request_void(&self, id: &str) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        if !is_erase_request_id(id) {
            require_provisioned(&hint)?;
            return Ok(false);
        }
        require_provisioned(&hint)?;

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let id_c = id.to_owned();

        let ctx_c = self.ctx.clone();
        self.ctx.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, head) = ctx_c
                .begin_space_write_tx(&mut client, TxMode::Erase)
                .await?;
            require_provisioned(&head)?;
            let s = schema.as_str();
            let gone = tx
                .execute(
                    &format!(
                        "DELETE FROM {s}.memory_erase_requests \
                         WHERE request_id OPERATOR(pg_catalog.=) $1"
                    ),
                    &[&id_c],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(gone == 1)
        })
    }

    pub(super) fn do_erase_dry_run_record(&self, run: EraseDryRun) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        run.check()?;
        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        require_provisioned(&hint)?;

        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let run_c = run.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<(), Vec<u64>> = self.ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let (tx, head) = ctx_c
                    .begin_space_write_tx(&mut client, TxMode::Admin)
                    .await?;
                require_provisioned(&head)?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }

                let s = schema_c.as_str();
                purge_expired_erase_in_tx(&tx, s, &space_c, &keys_c, run_c.at).await?;

                // Replace any existing dry run matching (eraser, target, plan).
                let target_lookups = all_epoch_lookups(
                    &keys_c,
                    &head.live_epochs,
                    LookupDomain::Owner,
                    run_c.target.as_bytes(),
                )?;
                let p_hash = plan_hash_bytes(&run_c.plan);
                let existing = tx
                    .query(
                        &format!(
                            "SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests \
                             WHERE request_id OPERATOR(pg_catalog.~~) '{DRY_RUN_REQUEST_PREFIX}%' \
                               AND target_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND plan_hash OPERATOR(pg_catalog.=) $2"
                        ),
                        &[&target_lookups, &p_hash],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                for row in existing {
                    let (mirror, payload) = open_erase_request_row(&row, &space_c, &keys_c)?;
                    if erase_dry_run_matches(
                        &mirror,
                        &payload,
                        &run_c.eraser,
                        &run_c.target,
                        &run_c.plan,
                    ) {
                        tx.execute(
                            &format!(
                                "DELETE FROM {s}.memory_erase_requests \
                                 WHERE request_id OPERATOR(pg_catalog.=) $1"
                            ),
                            &[&mirror.request_id],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    }
                }

                let (ek, lk) = lookup_epoch(&keys_c, head.current_epoch)?;
                let req_id = random_dry_run_id()?;
                let sealed = seal_erase_request_row(
                    &space_c,
                    head.current_epoch,
                    ek,
                    lk,
                    &req_id,
                    &run_c.target,
                    &run_c.plan,
                    run_c.at,
                    run_c.expires_at,
                    &erase_dry_run_to_payload(&run_c),
                )?;
                tx.execute(
                    &format!(
                        "INSERT INTO {s}.memory_erase_requests \
                         (request_id, target_lookup, plan_hash, epoch, created_at, expires_at, \
                          wrapped_key, sealed_eraser, sealed_mirror) \
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)"
                    ),
                    &[
                        &sealed.request_id,
                        &sealed.target_lookup,
                        &sealed.plan_hash,
                        &sealed.epoch_i64,
                        &sealed.created_at,
                        &sealed.expires_at,
                        &sealed.wrapped_key,
                        &sealed.sealed_eraser,
                        &sealed.sealed_mirror,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok(()))
            })?;

            match outcome {
                Ok(()) => return Ok(()),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_erase_dry_run(
        &self,
        eraser: &str,
        target: &str,
        plan: &str,
        now: Millis,
        take: bool,
    ) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        if take && hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        require_provisioned(&hint)?;
        let frozen = hint.frozen_move_id.is_some();

        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let eraser_c = eraser.to_owned();
            let target_c = target.to_owned();
            let plan_c = plan.to_owned();

            let ctx_c = self.ctx.clone();
            let outcome: Result<bool, Vec<u64>> = self.ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let s = schema_c.as_str();
                let p_hash = plan_hash_bytes(&plan_c);
                if frozen {
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                    let head = ctx_c.check_readable_head_auth(&tx).await?;
                    require_provisioned(&head)?;
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }
                    let target_lookups = all_epoch_lookups(
                        &keys_c,
                        &head.live_epochs,
                        LookupDomain::Owner,
                        target_c.as_bytes(),
                    )?;
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests \
                                 WHERE request_id OPERATOR(pg_catalog.~~) '{DRY_RUN_REQUEST_PREFIX}%' \
                                   AND target_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                   AND plan_hash OPERATOR(pg_catalog.=) $2 \
                                   AND expires_at OPERATOR(pg_catalog.>) $3"
                            ),
                            &[&target_lookups, &p_hash, &now],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    for row in rows {
                        let (mirror, payload) = open_erase_request_row(&row, &space_c, &keys_c)?;
                        if erase_dry_run_matches(&mirror, &payload, &eraser_c, &target_c, &plan_c) {
                            return Ok(Ok(true));
                        }
                    }
                    return Ok(Ok(false));
                }

                let mode = if take { TxMode::Erase } else { TxMode::Admin };
                let (tx, head) = ctx_c.begin_space_write_tx(&mut client, mode).await?;
                require_provisioned(&head)?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                purge_expired_erase_in_tx(&tx, s, &space_c, &keys_c, now).await?;
                let target_lookups = all_epoch_lookups(
                    &keys_c,
                    &head.live_epochs,
                    LookupDomain::Owner,
                    target_c.as_bytes(),
                )?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests \
                             WHERE request_id OPERATOR(pg_catalog.~~) '{DRY_RUN_REQUEST_PREFIX}%' \
                               AND target_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND plan_hash OPERATOR(pg_catalog.=) $2"
                        ),
                        &[&target_lookups, &p_hash],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut found_id: Option<String> = None;
                for row in rows {
                    let (mirror, payload) = open_erase_request_row(&row, &space_c, &keys_c)?;
                    if erase_dry_run_matches(&mirror, &payload, &eraser_c, &target_c, &plan_c) {
                        found_id = Some(mirror.request_id);
                        break;
                    }
                }
                if take && let Some(ref rid) = found_id {
                    tx.execute(
                        &format!(
                            "DELETE FROM {s}.memory_erase_requests \
                             WHERE request_id OPERATOR(pg_catalog.=) $1"
                        ),
                        &[rid],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok(found_id.is_some()))
            })?;

            match outcome {
                Ok(found) => return Ok(found),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_erasures_after(
        &self,
        instance: &str,
        limit: u32,
    ) -> Result<Vec<ErasureNotice>, StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        if hint.memory_rev == 0 {
            return Ok(Vec::new());
        }
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let inst_c = instance.to_owned();
            let lim_i64 = i64::from(limit);
            let ctx_c = self.ctx.clone();

            let outcome: Result<Vec<ErasureNotice>, Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                    let head = ctx_c.check_readable_head_auth(&tx).await?;
                    if head.memory_rev == 0 {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(Ok(Vec::new()));
                    }
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }

                    let s = schema_c.as_str();
                    let cur_seq_key = outbox_cursor_seq(&inst_c);
                    let cur_row = tx
                        .query_opt(
                            &format!(
                                "SELECT {OUTBOX_SELECT} FROM {s}.memory_erasure_outbox \
                                 WHERE seq OPERATOR(pg_catalog.=) $1 \
                                   AND instance_id OPERATOR(pg_catalog.=) $2"
                            ),
                            &[&cur_seq_key, &inst_c],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let after_seq = match cur_row {
                        Some(r) => {
                            let (mirror, payload) = open_outbox_row(&r, &space_c, &keys_c)?;
                            match payload {
                                MemoryOutboxPayload::Progress { swept_seq } => {
                                    swept_seq.max(mirror.swept_at.unwrap_or(0))
                                }
                                MemoryOutboxPayload::Notice { .. } => 0,
                            }
                        }
                        None => 0,
                    };

                    let rows = tx
                        .query(
                            &format!(
                                "SELECT {OUTBOX_SELECT} FROM {s}.memory_erasure_outbox \
                                 WHERE seq OPERATOR(pg_catalog.>) $1 \
                                   AND instance_id OPERATOR(pg_catalog.=) $2 \
                                 ORDER BY seq ASC LIMIT $3"
                            ),
                            &[&after_seq, &OUTBOX_LOG_INSTANCE, &lim_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;

                    let mut out = Vec::with_capacity(rows.len());
                    for row in rows {
                        let (mirror, payload) = open_outbox_row(&row, &space_c, &keys_c)?;
                        out.push(notice_from_outbox(mirror, payload)?);
                    }
                    Ok(Ok(out))
                })?;

            match outcome {
                Ok(notices) => return Ok(notices),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_erasure_swept(&self, instance: &str, seq: i64) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let inst_c = instance.to_owned();

            let ctx_c = self.ctx.clone();
            let outcome: Result<(), Vec<u64>> = self.ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let (tx, head) =
                    ctx_c.begin_space_write_tx(&mut client, TxMode::Admin).await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }

                let s = schema_c.as_str();
                let cur_seq_key = outbox_cursor_seq(&inst_c);
                let existing = tx
                    .query_opt(
                        &format!(
                            "SELECT {OUTBOX_SELECT} FROM {s}.memory_erasure_outbox \
                             WHERE seq OPERATOR(pg_catalog.=) $1 \
                               AND instance_id OPERATOR(pg_catalog.=) $2"
                        ),
                        &[&cur_seq_key, &inst_c],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let prev = match existing {
                    Some(r) => {
                        let (mirror, payload) = open_outbox_row(&r, &space_c, &keys_c)?;
                        match payload {
                            MemoryOutboxPayload::Progress { swept_seq } => {
                                swept_seq.max(mirror.swept_at.unwrap_or(0))
                            }
                            MemoryOutboxPayload::Notice { .. } => 0,
                        }
                    }
                    None => 0,
                };
                if seq <= prev {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(Ok(()));
                }
                let (ek, _) = lookup_epoch(&keys_c, head.current_epoch)?;
                let sealed = seal_outbox_row(
                    &space_c,
                    head.current_epoch,
                    ek,
                    cur_seq_key,
                    &inst_c,
                    0,
                    Some(seq),
                    &MemoryOutboxPayload::Progress { swept_seq: seq },
                )?;
                tx.execute(
                    &format!(
                        "INSERT INTO {s}.memory_erasure_outbox \
                         (seq, instance_id, epoch, created_at, swept_at, wrapped_key, sealed_notice, sealed_mirror) \
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) \
                         ON CONFLICT (seq) DO UPDATE SET \
                             instance_id = EXCLUDED.instance_id, \
                             epoch = EXCLUDED.epoch, \
                             created_at = EXCLUDED.created_at, \
                             swept_at = EXCLUDED.swept_at, \
                             wrapped_key = EXCLUDED.wrapped_key, \
                             sealed_notice = EXCLUDED.sealed_notice, \
                             sealed_mirror = EXCLUDED.sealed_mirror"
                    ),
                    &[
                        &sealed.seq,
                        &sealed.instance_id,
                        &sealed.epoch_i64,
                        &sealed.created_at,
                        &sealed.swept_at,
                        &sealed.wrapped_key,
                        &sealed.sealed_notice,
                        &sealed.sealed_mirror,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok(()))
            })?;

            match outcome {
                Ok(()) => return Ok(()),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn purge_expired_erase_state(&self, now: Millis) -> Result<(), StoreError> {
        let hint = self.ctx.read_head_hint()?;
        require_provisioned(&hint)?;
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<(), Vec<u64>> = self.ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let (tx, head) = ctx_c
                    .begin_space_write_tx(&mut client, TxMode::Erase)
                    .await?;
                require_provisioned(&head)?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                purge_expired_erase_in_tx(&tx, schema_c.as_str(), &space_c, &keys_c, now).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok(()))
            })?;

            match outcome {
                Ok(()) => return Ok(()),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }
}

async fn purge_expired_erase_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    now: Millis,
) -> Result<(), StoreError> {
    let rows = tx
        .query(
            &format!(
                "SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests \
                 WHERE expires_at OPERATOR(pg_catalog.<=) $1"
            ),
            &[&now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in &rows {
        let (mirror, _) = open_erase_request_row(row, space_id, keys)?;
        if mirror.expires_at > now {
            return Err(StoreError::Corrupt(format!(
                "erase request `{}` expires_at disagrees with verified mirror",
                mirror.request_id
            )));
        }
        tx.execute(
            &format!(
                "DELETE FROM {s}.memory_erase_requests \
                 WHERE request_id OPERATOR(pg_catalog.=) $1"
            ),
            &[&mirror.request_id],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    Ok(())
}

/// Append `ids` (sorted, deduped, chunked by [`MAX_NOTICE_IDS`]) to `memory_erasure_outbox` inside
/// an open write transaction.
pub(crate) async fn append_outbox_notices(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    current_epoch: u64,
    keys: &EpochKeyMap,
    ids: &[String],
    at: Millis,
) -> Result<(), StoreError> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut sorted: Vec<String> = ids.to_vec();
    sorted.sort();
    sorted.dedup();

    let mut next_seq: i64 = tx
        .query_one(
            &format!(
                "SELECT COALESCE(MAX(seq), 0) FROM {s}.memory_erasure_outbox \
                 WHERE seq OPERATOR(pg_catalog.>) 0"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);

    let (ek_cur, _) = lookup_epoch(keys, current_epoch)?;
    for chunk in sorted.chunks(MAX_NOTICE_IDS) {
        next_seq += 1;
        let sealed = seal_outbox_row(
            space_id,
            current_epoch,
            ek_cur,
            next_seq,
            OUTBOX_LOG_INSTANCE,
            at,
            None,
            &MemoryOutboxPayload::Notice {
                ids: chunk.to_vec(),
                at,
            },
        )?;
        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_erasure_outbox \
                 (seq, instance_id, epoch, created_at, swept_at, wrapped_key, sealed_notice, sealed_mirror) \
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)"
            ),
            &[
                &sealed.seq,
                &sealed.instance_id,
                &sealed.epoch_i64,
                &sealed.created_at,
                &sealed.swept_at,
                &sealed.wrapped_key,
                &sealed.sealed_notice,
                &sealed.sealed_mirror,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    Ok(())
}

/// Resolve blind-erasure targets (`ResolvedTarget`) purely from live `memory_records`/`memory_versions`
/// rows cross-checked against authenticated epoch-wrapped `erase_target` markers (reads ZERO
/// `memory_keys`, works for live records whose keys are unreadable as well as pending records, and
/// fails closed with `Corrupt` if any selected owned record is missing its marker or has a stale
/// marker version).
async fn resolve_erase_entries_keyless(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
    owners: &[String],
    ids: Option<&[String]>,
) -> Result<Vec<ResolvedTarget>, StoreError> {
    if let Some(id_list) = ids
        && id_list.is_empty()
    {
        return Ok(Vec::new());
    }
    let owner_set: HashSet<&str> = owners.iter().map(String::as_str).collect();
    let id_filter: Option<HashSet<&str>> =
        ids.map(|list| list.iter().map(String::as_str).collect());

    let mut owner_lookups = Vec::with_capacity(owners.len() * live_epochs.len());
    for owner in owners {
        for &ep in live_epochs {
            let (_, lk) = lookup_epoch(keys, ep)?;
            owner_lookups.push(lookup_value(lk, LookupDomain::Owner, owner.as_bytes()));
        }
    }

    let live_rows = if let Some(id_list) = ids {
        let mut id_lookups = Vec::with_capacity(id_list.len() * live_epochs.len());
        for id in id_list {
            for &ep in live_epochs {
                let (_, lk) = lookup_epoch(keys, ep)?;
                id_lookups.push(lookup_value(lk, LookupDomain::MemoryRecord, id.as_bytes()));
            }
        }
        tx.query(
            &format!(
                "SELECT r.record_lookup, r.epoch, r.owner_lookup, \
                        (SELECT v.record_version FROM {s}.memory_versions v \
                         WHERE v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                           AND v.recorded_until IS NULL) AS cur_ver \
                 FROM {s}.memory_records r \
                 WHERE r.owner_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND r.record_lookup OPERATOR(pg_catalog.=) ANY($2)"
            ),
            &[&owner_lookups, &id_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    } else {
        tx.query(
            &format!(
                "SELECT r.record_lookup, r.epoch, r.owner_lookup, \
                        (SELECT v.record_version FROM {s}.memory_versions v \
                         WHERE v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                           AND v.recorded_until IS NULL) AS cur_ver \
                 FROM {s}.memory_records r \
                 WHERE r.owner_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&owner_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    };

    let mut live_versions: HashMap<Vec<u8>, (u64, Vec<u8>, u32)> =
        HashMap::with_capacity(live_rows.len());
    for row in live_rows {
        let rec_lookup: Vec<u8> = row.get(0);
        let row_epoch = super::codec::parse_epoch_i64(row.get(1))?;
        let row_owner_lookup: Vec<u8> = row.get(2);
        let cur_ver_opt: Option<i64> = row.get(3);
        let cur_ver_i64 = cur_ver_opt.ok_or_else(|| {
            StoreError::Corrupt("memory record missing current version during erase".to_owned())
        })?;
        let cur_ver = parse_version_i64(cur_ver_i64)?;
        live_versions.insert(rec_lookup, (row_epoch, row_owner_lookup, cur_ver));
    }

    let marker_rows = tx
        .query(
            &format!(
                "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                 WHERE kind OPERATOR(pg_catalog.=) $1"
            ),
            &[&MARKER_ERASE_TARGET],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut resolved_by_lookup: HashMap<Vec<u8>, ResolvedTarget> =
        HashMap::with_capacity(live_versions.len());
    for mrow in &marker_rows {
        let (_, payload) = open_marker_row(mrow, space_id, keys)?;
        let MemoryMarkerPayload::EraseTarget {
            record_id,
            owner,
            latest_version,
            access,
            capture_key,
            agent_id,
        } = payload
        else {
            continue;
        };
        if !owner_set.contains(owner.as_str()) {
            continue;
        }
        if let Some(ref set) = id_filter
            && !set.contains(record_id.as_str())
        {
            continue;
        }
        let rec_lookups = all_epoch_lookups(
            keys,
            live_epochs,
            LookupDomain::MemoryRecord,
            record_id.as_bytes(),
        )?;
        let Some((matched_lookup, (row_epoch, row_owner_lookup, cur_ver))) = rec_lookups
            .into_iter()
            .find_map(|l| live_versions.get(&l).map(|v| (l, v)))
        else {
            return Err(StoreError::Corrupt(format!(
                "erase target marker for {record_id} disagrees with live memory_records owner selection"
            )));
        };
        let (_, row_lk) = lookup_epoch(keys, *row_epoch)?;
        let expected_owner_lookup = lookup_value(row_lk, LookupDomain::Owner, owner.as_bytes());
        if *row_owner_lookup != expected_owner_lookup {
            return Err(StoreError::Corrupt(format!(
                "erase target marker owner for {record_id} disagrees with memory_records.owner_lookup"
            )));
        }
        if *cur_ver != latest_version {
            return Err(StoreError::Corrupt(format!(
                "stale erase target marker for {record_id}: marker v{latest_version} != current v{cur_ver}"
            )));
        }
        if access.is_empty() {
            return Err(StoreError::Corrupt(format!(
                "erase target marker for {record_id} missing authenticated access set"
            )));
        }
        if resolved_by_lookup.contains_key(&matched_lookup) {
            return Err(StoreError::Corrupt(format!(
                "duplicate erase target marker for {record_id}"
            )));
        }
        resolved_by_lookup.insert(
            matched_lookup.clone(),
            ResolvedTarget {
                record_lookup: matched_lookup,
                record_id,
                owner,
                access,
                capture_key,
                agent_id,
                latest_version,
            },
        );
    }

    if resolved_by_lookup.len() != live_versions.len() {
        return Err(StoreError::Corrupt(format!(
            "incomplete erase plan: {} owned memory record(s) missing authenticated erase_target markers",
            live_versions.len().saturating_sub(resolved_by_lookup.len())
        )));
    }

    let mut out: Vec<ResolvedTarget> = resolved_by_lookup.into_values().collect();
    out.sort_by(|a, b| a.record_id.cmp(&b.record_id));
    Ok(out)
}

/// Resolve blind-erasure targets (`id`, `record_version`) purely from authenticated epoch-wrapped
/// `erase_target` markers (reads ZERO per-record `memory_keys`, fails closed on missing/stale markers).
async fn resolve_erase_plan_keyless(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
    owners: &[String],
    ids: Option<&[String]>,
) -> Result<Vec<EraseTarget>, StoreError> {
    let resolved =
        resolve_erase_entries_keyless(tx, s, space_id, live_epochs, keys, owners, ids).await?;
    let mut out: Vec<EraseTarget> = resolved
        .into_iter()
        .map(|t| EraseTarget {
            id: t.record_id,
            record_version: t.latest_version,
        })
        .collect();
    out.sort();
    out.dedup();
    Ok(out)
}

async fn resolve_erase_targets_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
    owners: &[String],
    ids: Option<&[String]>,
) -> Result<Vec<ResolvedTarget>, StoreError> {
    resolve_erase_entries_keyless(tx, s, space_id, live_epochs, keys, owners, ids).await
}
