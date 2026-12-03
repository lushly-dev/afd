//! Bounded-batch `state_lookup` reindexing for every `@state` table whose rows can outlive the
//! 31-day `state_lookup_prev` retention window (`usage_events`, `tasks`, `limit_hits`,
//! `limit_bytes`, `person_decisions`, and `person_logins`).
//!
//! Every batch transaction acquires `<state>.head FOR UPDATE` (`lock_state_head`) BEFORE scanning
//! so concurrent state writes (which take `share_state_head`) and epoch rotations serialize
//! cleanly without deadlock.

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, encode_hex, lookup_value};
use crate::tx::{AdvisoryNamespace, TxMode, advisory_lock_key, begin_write_tx};

use super::authority::AuthorityPinnedConn;
use super::mirrors::{
    LimitByteMirror, LimitHitMirror, PersonDecisionCols, PersonDecisionMirror, PersonLoginCols,
    PersonLoginMirror, TaskCols, TaskMirror, UsageEventMirror,
};
use super::person_rows::StoredLoginRecord;
use super::rotation_rows::{decode_hex, reseal_mirror, rewrap_dk};
use super::{
    PgStateContext, lock_state_head, open_state_identifier, open_state_mirror, open_state_value,
    pk_hex,
};

async fn begin_pinned_reindex_tx<'a>(
    client: &'a mut tokio_postgres::Client,
    pinned: &AuthorityPinnedConn,
) -> Result<Transaction<'a>, StoreError> {
    let tx = begin_write_tx(client, TxMode::Rotation).await?;
    let s = pinned.ctx().schema().as_str();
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
    // Canonical lock order: `{s}:deployment-instances` SHARED -> `<state>.head` FOR UPDATE ->
    // re-verify the exact pinned authority proof on this dedicated connection (Class 2).
    let _head = lock_state_head(&tx, pinned.ctx().schema()).await?;
    let _ = pinned.reverify_exact_proof_on_tx(&tx).await?;
    Ok(tx)
}

/// Reindex one bounded page (`seq > after_seq`, up to `limit` rows) of `usage_events` rows whose
/// `id_lookup` or `task_lookup` was computed under an older `state_lookup` key to the current
/// `state_lookup` key (preserving each row's epoch). Caller MUST hold `<state>.head FOR UPDATE`
/// in `tx` before calling so concurrent epoch rotation cannot rewrap a row between scan and
/// update. Advisory locks are acquired in ascending `mirror.id` order to match
/// `PgUsageStore::append`.
///
/// Returns `(rows_updated, last_seq_scanned, rows_scanned)`.
pub(crate) async fn reindex_usage_state_lookups_batch_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    after_seq: i64,
    limit: i64,
) -> Result<(u64, Option<i64>, usize), StoreError> {
    let s = ctx.schema().as_str();
    let (cur_state_lk, _) = ctx.state_lookup_keys_consistent()?;
    let rows = tx
        .query(
            &format!(
                "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                        wrapped_key, sealed_mirror \
                 FROM {s}.usage_events \
                 WHERE seq OPERATOR(pg_catalog.>) $1 \
                 ORDER BY seq ASC LIMIT $2"
            ),
            &[&after_seq, &limit],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let scanned = rows.len();
    let mut last_seq: Option<i64> = None;
    let mut pending = Vec::new();
    for r in rows {
        let seq_i64: i64 = r.get(0);
        last_seq = Some(seq_i64);
        let old_id_lk: Vec<u8> = r.get(1);
        let old_owner: Option<Vec<u8>> = r.get(2);
        let old_task_lk: Option<Vec<u8>> = r.get(3);
        let row_ep = u64::try_from(r.get::<_, i64>(4))
            .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
        let at_ms: i64 = r.get(5);
        let wk: Vec<u8> = r.get(6);
        let sm: Vec<u8> = r.get(7);
        let old_pk = pk_hex(&old_id_lk);
        let (dk, mirror) =
            open_state_mirror::<UsageEventMirror>(ctx, row_ep, "usage_events", &old_pk, &wk, &sm)?;
        mirror.verify(
            seq_i64,
            &old_id_lk,
            old_owner.as_deref(),
            old_task_lk.as_deref(),
            at_ms,
        )?;
        let new_id_lk = lookup_value(&cur_state_lk, LookupDomain::UsageId, mirror.id.as_bytes());
        let new_task_lk = match mirror.task_key_hex.as_deref() {
            Some(hex_str) => {
                let raw = decode_hex(hex_str).ok_or_else(|| {
                    StoreError::Corrupt("malformed task_key_hex in UsageEventMirror".to_owned())
                })?;
                Some(lookup_value(&cur_state_lk, LookupDomain::UsageTask, &raw))
            }
            None => old_task_lk.clone(),
        };
        if new_id_lk == old_id_lk && new_task_lk == old_task_lk {
            continue;
        }
        pending.push((seq_i64, row_ep, dk, mirror, new_id_lk, new_task_lk));
    }
    // Sort by `mirror.id` before acquiring `usage-id:<id>` advisory locks so lock ordering matches
    // `PgUsageStore::append` and cannot deadlock.
    pending.sort_by(|a, b| a.3.id.cmp(&b.3.id).then_with(|| a.0.cmp(&b.0)));
    let mut updated = 0_u64;
    for (seq_i64, row_ep, dk, mut mirror, new_id_lk, new_task_lk) in pending {
        let (lk1, lk2) = ctx.secret_advisory_lock_key("usage-id", &mirror.id)?;
        tx.query_one(
            "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
            &[&lk1, &lk2],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        let row_ek = ctx.epoch_key(row_ep)?;
        let new_pk = pk_hex(&new_id_lk);
        mirror.id_lookup = new_pk.clone();
        mirror.task_lookup = new_task_lk.as_deref().map(encode_hex);
        let new_wk = rewrap_dk(&row_ek, row_ep, "usage_events", &new_pk, &dk)?;
        let new_sm = reseal_mirror(&dk, "usage_events", &mirror)?;
        tx.execute(
            &format!(
                "UPDATE {s}.usage_events \
                 SET id_lookup = $2, task_lookup = $3, wrapped_key = $4, sealed_mirror = $5 \
                 WHERE seq OPERATOR(pg_catalog.=) $1"
            ),
            &[&seq_i64, &new_id_lk, &new_task_lk, &new_wk, &new_sm],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        updated += 1;
    }
    Ok((updated, last_seq, scanned))
}

/// Reindex all retained `usage_events` rows on `pinned`, re-verifying the exact pinned authority
/// proof inside every bounded batch transaction (including the final zero-update pass; Class 2).
pub(crate) fn reindex_usage_lookups_on_pinned(
    pinned: &AuthorityPinnedConn,
) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let pinned_bg = pinned.clone();
    pinned.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let batch_limit = i64::from(crate::rotation::MAX_ROTATE_BATCH);
        let batch_usize = usize::try_from(crate::rotation::MAX_ROTATE_BATCH).unwrap_or(500);
        let mut total_updated = 0_u64;
        for _pass in 0..8 {
            let mut cursor: i64 = 0;
            let mut pass_updated = 0_u64;
            loop {
                let tx = begin_pinned_reindex_tx(&mut client, &pinned_bg).await?;
                let (updated, last_seq, scanned) =
                    reindex_usage_state_lookups_batch_tx(&tx, pinned_bg.ctx(), cursor, batch_limit)
                        .await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                pass_updated = pass_updated.saturating_add(updated);
                total_updated = total_updated.saturating_add(updated);
                let Some(next_cursor) = last_seq else {
                    break;
                };
                cursor = next_cursor;
                if scanned < batch_usize {
                    break;
                }
            }
            if pass_updated == 0 {
                return Ok(total_updated);
            }
        }
        Err(StoreError::Busy)
    })
}

/// Reindex all surviving `tasks`, `limit_hits`, `limit_bytes`, `person_decisions`, and
/// `person_logins` rows to the current `state_lookup` key on `pinned` before retiring
/// `state_lookup_prev` (Class 2).
pub(crate) fn reindex_non_usage_state_lookups_on_pinned(
    pinned: &AuthorityPinnedConn,
) -> Result<u64, StoreError> {
    let mut total = 0_u64;
    total = total.saturating_add(reindex_task_state_lookups(pinned)?);
    total = total.saturating_add(reindex_limit_hits_state_lookups(pinned)?);
    total = total.saturating_add(reindex_limit_bytes_state_lookups(pinned)?);
    total = total.saturating_add(reindex_person_decisions_state_lookups(pinned)?);
    total = total.saturating_add(reindex_person_logins_state_lookups(pinned)?);
    Ok(total)
}

fn reindex_task_state_lookups(pinned: &AuthorityPinnedConn) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let pinned_bg = pinned.clone();
    pinned.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let ctx_bg = pinned_bg.ctx();
        let batch_limit = i64::from(crate::rotation::MAX_ROTATE_BATCH);
        let batch_usize = usize::try_from(crate::rotation::MAX_ROTATE_BATCH).unwrap_or(500);
        let s = ctx_bg.schema().as_str().to_owned();
        let mut total_updated = 0_u64;
        for _pass in 0..8 {
            let mut cursor: Option<Vec<u8>> = None;
            let mut pass_updated = 0_u64;
            loop {
                let tx = begin_pinned_reindex_tx(&mut client, &pinned_bg).await?;
                let (cur_state_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, \
                                    updated_ms, expires_ms, lease_until_ms, wrapped_key, \
                                    sealed_mirror \
                             FROM {s}.tasks \
                             WHERE ($1::bytea IS NULL OR id_lookup OPERATOR(pg_catalog.>) $1) \
                             ORDER BY id_lookup ASC LIMIT $2"
                        ),
                        &[&cursor, &batch_limit],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let scanned = rows.len();
                let mut last_id_lk: Option<Vec<u8>> = None;
                let mut batch_updated = 0_u64;
                for r in rows {
                    let old_id_lk: Vec<u8> = r.get(0);
                    last_id_lk = Some(old_id_lk.clone());
                    let ow_lk: Vec<u8> = r.get(1);
                    let row_ep = u64::try_from(r.get::<_, i64>(2))
                        .map_err(|_| StoreError::Corrupt("negative tasks epoch".to_owned()))?;
                    let status_lk: Vec<u8> = r.get(3);
                    let created_ms: i64 = r.get(4);
                    let updated_ms: i64 = r.get(5);
                    let expires_ms: i64 = r.get(6);
                    let lease_until_ms: Option<i64> = r.get(7);
                    let wk: Vec<u8> = r.get(8);
                    let sm: Vec<u8> = r.get(9);
                    let old_pk = pk_hex(&old_id_lk);
                    let (dk, mut mirror) = open_state_mirror::<TaskMirror>(
                        ctx_bg, row_ep, "tasks", &old_pk, &wk, &sm,
                    )?;
                    mirror.verify(TaskCols {
                        id_lookup: &old_id_lk,
                        owner_lookup: &ow_lk,
                        status_lookup: &status_lk,
                        created_ms,
                        updated_ms,
                        expires_ms,
                        lease_until_ms,
                    })?;
                    let new_id_lk =
                        lookup_value(&cur_state_lk, LookupDomain::TaskId, mirror.id.as_bytes());
                    if new_id_lk == old_id_lk {
                        continue;
                    }
                    let row_ek = ctx_bg.epoch_key(row_ep)?;
                    let new_pk = pk_hex(&new_id_lk);
                    mirror.id_lookup = new_pk.clone();
                    let new_wk = rewrap_dk(&row_ek, row_ep, "tasks", &new_pk, &dk)?;
                    let new_sm = reseal_mirror(&dk, "tasks", &mirror)?;
                    tx.execute(
                        &format!(
                            "UPDATE {s}.tasks \
                             SET id_lookup = $2, wrapped_key = $3, sealed_mirror = $4 \
                             WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&old_id_lk, &new_id_lk, &new_wk, &new_sm],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    batch_updated += 1;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                pass_updated = pass_updated.saturating_add(batch_updated);
                total_updated = total_updated.saturating_add(batch_updated);
                let Some(next_cursor) = last_id_lk else {
                    break;
                };
                cursor = Some(next_cursor);
                if scanned < batch_usize {
                    break;
                }
            }
            if pass_updated == 0 {
                return Ok(total_updated);
            }
        }
        Err(StoreError::Busy)
    })
}

fn reindex_limit_hits_state_lookups(pinned: &AuthorityPinnedConn) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let pinned_bg = pinned.clone();
    pinned.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let ctx_bg = pinned_bg.ctx();
        let batch_limit = i64::from(crate::rotation::MAX_ROTATE_BATCH);
        let batch_usize = usize::try_from(crate::rotation::MAX_ROTATE_BATCH).unwrap_or(500);
        let s = ctx_bg.schema().as_str().to_owned();
        let mut total_updated = 0_u64;
        for _pass in 0..8 {
            let mut cursor: i64 = 0;
            let mut pass_updated = 0_u64;
            loop {
                let tx = begin_pinned_reindex_tx(&mut client, &pinned_bg).await?;
                let (cur_state_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, \
                                    sealed_mirror, sealed_key \
                             FROM {s}.limit_hits \
                             WHERE id OPERATOR(pg_catalog.>) $1 \
                             ORDER BY id ASC LIMIT $2"
                        ),
                        &[&cursor, &batch_limit],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let scanned = rows.len();
                let mut last_id: Option<i64> = None;
                let mut batch_updated = 0_u64;
                for r in rows {
                    let row_id: i64 = r.get(0);
                    last_id = Some(row_id);
                    let old_kl: Vec<u8> = r.get(1);
                    let row_ep = u64::try_from(r.get::<_, i64>(2))
                        .map_err(|_| StoreError::Corrupt("negative limit_hits epoch".to_owned()))?;
                    let at_ms: i64 = r.get(3);
                    let exp_ms: i64 = r.get(4);
                    let wk: Vec<u8> = r.get(5);
                    let sm: Vec<u8> = r.get(6);
                    let sk: Vec<u8> = r.get(7);
                    let row_pk = row_id.to_string();
                    let (dk, mut mirror) = open_state_mirror::<LimitHitMirror>(
                        ctx_bg,
                        row_ep,
                        "limit_hits",
                        &row_pk,
                        &wk,
                        &sm,
                    )?;
                    mirror.verify(row_id, &old_kl, at_ms, exp_ms)?;
                    let raw_key =
                        open_state_identifier(&dk, "limit_hits", &row_pk, "sealed_key", &sk)?;
                    let new_kl = lookup_value(&cur_state_lk, LookupDomain::LimitKey, &raw_key);
                    if new_kl == old_kl {
                        continue;
                    }
                    mirror.key_lookup = encode_hex(&new_kl);
                    let new_sm = reseal_mirror(&dk, "limit_hits", &mirror)?;
                    tx.execute(
                        &format!(
                            "UPDATE {s}.limit_hits \
                             SET key_lookup = $2, sealed_mirror = $3 \
                             WHERE id OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&row_id, &new_kl, &new_sm],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    batch_updated += 1;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                pass_updated = pass_updated.saturating_add(batch_updated);
                total_updated = total_updated.saturating_add(batch_updated);
                let Some(next_cursor) = last_id else {
                    break;
                };
                cursor = next_cursor;
                if scanned < batch_usize {
                    break;
                }
            }
            if pass_updated == 0 {
                return Ok(total_updated);
            }
        }
        Err(StoreError::Busy)
    })
}

fn reindex_limit_bytes_state_lookups(pinned: &AuthorityPinnedConn) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let pinned_bg = pinned.clone();
    pinned.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let ctx_bg = pinned_bg.ctx();
        let batch_limit = i64::from(crate::rotation::MAX_ROTATE_BATCH);
        let batch_usize = usize::try_from(crate::rotation::MAX_ROTATE_BATCH).unwrap_or(500);
        let s = ctx_bg.schema().as_str().to_owned();
        let mut total_updated = 0_u64;
        for _pass in 0..8 {
            let mut cursor: i64 = 0;
            let mut pass_updated = 0_u64;
            loop {
                let tx = begin_pinned_reindex_tx(&mut client, &pinned_bg).await?;
                let (cur_state_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, \
                                    sealed_mirror, sealed_key \
                             FROM {s}.limit_bytes \
                             WHERE id OPERATOR(pg_catalog.>) $1 \
                             ORDER BY id ASC LIMIT $2"
                        ),
                        &[&cursor, &batch_limit],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let scanned = rows.len();
                let mut last_id: Option<i64> = None;
                let mut batch_updated = 0_u64;
                for r in rows {
                    let row_id: i64 = r.get(0);
                    last_id = Some(row_id);
                    let old_kl: Vec<u8> = r.get(1);
                    let row_ep = u64::try_from(r.get::<_, i64>(2)).map_err(|_| {
                        StoreError::Corrupt("negative limit_bytes epoch".to_owned())
                    })?;
                    let at_ms: i64 = r.get(3);
                    let exp_ms: i64 = r.get(4);
                    let wk: Vec<u8> = r.get(5);
                    let sm: Vec<u8> = r.get(6);
                    let sk: Vec<u8> = r.get(7);
                    let row_pk = row_id.to_string();
                    let (dk, mut mirror) = open_state_mirror::<LimitByteMirror>(
                        ctx_bg,
                        row_ep,
                        "limit_bytes",
                        &row_pk,
                        &wk,
                        &sm,
                    )?;
                    mirror.verify(row_id, &old_kl, at_ms, exp_ms)?;
                    let raw_key =
                        open_state_identifier(&dk, "limit_bytes", &row_pk, "sealed_key", &sk)?;
                    let new_kl = lookup_value(&cur_state_lk, LookupDomain::LimitKey, &raw_key);
                    if new_kl == old_kl {
                        continue;
                    }
                    mirror.key_lookup = encode_hex(&new_kl);
                    let new_sm = reseal_mirror(&dk, "limit_bytes", &mirror)?;
                    tx.execute(
                        &format!(
                            "UPDATE {s}.limit_bytes \
                             SET key_lookup = $2, sealed_mirror = $3 \
                             WHERE id OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&row_id, &new_kl, &new_sm],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    batch_updated += 1;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                pass_updated = pass_updated.saturating_add(batch_updated);
                total_updated = total_updated.saturating_add(batch_updated);
                let Some(next_cursor) = last_id else {
                    break;
                };
                cursor = next_cursor;
                if scanned < batch_usize {
                    break;
                }
            }
            if pass_updated == 0 {
                return Ok(total_updated);
            }
        }
        Err(StoreError::Busy)
    })
}

fn reindex_person_decisions_state_lookups(pinned: &AuthorityPinnedConn) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let pinned_bg = pinned.clone();
    pinned.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let ctx_bg = pinned_bg.ctx();
        let batch_limit = i64::from(crate::rotation::MAX_ROTATE_BATCH);
        let batch_usize = usize::try_from(crate::rotation::MAX_ROTATE_BATCH).unwrap_or(500);
        let s = ctx_bg.schema().as_str().to_owned();
        let mut total_updated = 0_u64;
        for _pass in 0..8 {
            let mut cursor: Option<Vec<u8>> = None;
            let mut pass_updated = 0_u64;
            loop {
                let tx = begin_pinned_reindex_tx(&mut client, &pinned_bg).await?;
                let (cur_state_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id_lookup, call_lookup, subject_lookup, epoch, status, \
                                    created_ms, expires_ms, decided_ms, wrapped_key, sealed_mirror \
                             FROM {s}.person_decisions \
                             WHERE ($1::bytea IS NULL OR id_lookup OPERATOR(pg_catalog.>) $1) \
                             ORDER BY id_lookup ASC LIMIT $2"
                        ),
                        &[&cursor, &batch_limit],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let scanned = rows.len();
                let mut last_id_lk: Option<Vec<u8>> = None;
                let mut batch_updated = 0_u64;
                for r in rows {
                    let old_id_lk: Vec<u8> = r.get(0);
                    last_id_lk = Some(old_id_lk.clone());
                    let call_lk: Vec<u8> = r.get(1);
                    let subj_lk: Vec<u8> = r.get(2);
                    let row_ep = u64::try_from(r.get::<_, i64>(3)).map_err(|_| {
                        StoreError::Corrupt("negative person_decisions epoch".to_owned())
                    })?;
                    let status: String = r.get(4);
                    let created_ms: i64 = r.get(5);
                    let expires_ms: i64 = r.get(6);
                    let decided_ms: Option<i64> = r.get(7);
                    let wk: Vec<u8> = r.get(8);
                    let sm: Vec<u8> = r.get(9);
                    let old_pk = pk_hex(&old_id_lk);
                    let (dk, mut mirror) = open_state_mirror::<PersonDecisionMirror>(
                        ctx_bg,
                        row_ep,
                        "person_decisions",
                        &old_pk,
                        &wk,
                        &sm,
                    )?;
                    mirror.verify(PersonDecisionCols {
                        id_lookup: &old_id_lk,
                        call_lookup: &call_lk,
                        subject_lookup: &subj_lk,
                        status: &status,
                        created_ms,
                        expires_ms,
                        decided_ms,
                    })?;
                    let new_id_lk = lookup_value(
                        &cur_state_lk,
                        LookupDomain::PersonDecisionId,
                        mirror.id.as_bytes(),
                    );
                    if new_id_lk == old_id_lk {
                        continue;
                    }
                    let row_ek = ctx_bg.epoch_key(row_ep)?;
                    let new_pk = pk_hex(&new_id_lk);
                    mirror.id_lookup = new_pk.clone();
                    let new_wk = rewrap_dk(&row_ek, row_ep, "person_decisions", &new_pk, &dk)?;
                    let new_sm = reseal_mirror(&dk, "person_decisions", &mirror)?;
                    tx.execute(
                        &format!(
                            "UPDATE {s}.person_decisions \
                             SET id_lookup = $2, wrapped_key = $3, sealed_mirror = $4 \
                             WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&old_id_lk, &new_id_lk, &new_wk, &new_sm],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    batch_updated += 1;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                pass_updated = pass_updated.saturating_add(batch_updated);
                total_updated = total_updated.saturating_add(batch_updated);
                let Some(next_cursor) = last_id_lk else {
                    break;
                };
                cursor = Some(next_cursor);
                if scanned < batch_usize {
                    break;
                }
            }
            if pass_updated == 0 {
                return Ok(total_updated);
            }
        }
        Err(StoreError::Busy)
    })
}

fn reindex_person_logins_state_lookups(pinned: &AuthorityPinnedConn) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let pinned_bg = pinned.clone();
    pinned.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let ctx_bg = pinned_bg.ctx();
        let batch_limit = i64::from(crate::rotation::MAX_ROTATE_BATCH);
        let batch_usize = usize::try_from(crate::rotation::MAX_ROTATE_BATCH).unwrap_or(500);
        let s = ctx_bg.schema().as_str().to_owned();
        let mut total_updated = 0_u64;
        for _pass in 0..8 {
            let mut cursor: Option<Vec<u8>> = None;
            let mut pass_updated = 0_u64;
            loop {
                let tx = begin_pinned_reindex_tx(&mut client, &pinned_bg).await?;
                let (cur_state_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id_lookup, decision_lookup, browser_lookup, kind_lookup, \
                                    epoch, status, created_ms, expires_ms, wrapped_key, \
                                    sealed_mirror, sealed_body \
                             FROM {s}.person_logins \
                             WHERE ($1::bytea IS NULL OR id_lookup OPERATOR(pg_catalog.>) $1) \
                             ORDER BY id_lookup ASC LIMIT $2"
                        ),
                        &[&cursor, &batch_limit],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let scanned = rows.len();
                let mut last_id_lk: Option<Vec<u8>> = None;
                let mut batch_updated = 0_u64;
                for r in rows {
                    let old_id_lk: Vec<u8> = r.get(0);
                    last_id_lk = Some(old_id_lk.clone());
                    let old_dec_lk: Vec<u8> = r.get(1);
                    let old_br_lk: Vec<u8> = r.get(2);
                    let kind_lk: Vec<u8> = r.get(3);
                    let row_ep = u64::try_from(r.get::<_, i64>(4)).map_err(|_| {
                        StoreError::Corrupt("negative person_logins epoch".to_owned())
                    })?;
                    let status: String = r.get(5);
                    let created_ms: i64 = r.get(6);
                    let expires_ms: i64 = r.get(7);
                    let wk: Vec<u8> = r.get(8);
                    let sm: Vec<u8> = r.get(9);
                    let sb: Vec<u8> = r.get(10);
                    let old_pk = pk_hex(&old_id_lk);
                    let (dk, mut mirror) = open_state_mirror::<PersonLoginMirror>(
                        ctx_bg,
                        row_ep,
                        "person_logins",
                        &old_pk,
                        &wk,
                        &sm,
                    )?;
                    mirror.verify(PersonLoginCols {
                        id_lookup: &old_id_lk,
                        decision_lookup: &old_dec_lk,
                        browser_lookup: &old_br_lk,
                        kind_lookup: &kind_lk,
                        status: &status,
                        created_ms,
                        expires_ms,
                    })?;
                    let raw_body =
                        open_state_value(&dk, "person_logins", &mirror.id, "sealed_body", &sb)?;
                    let body: StoredLoginRecord = serde_json::from_slice(&raw_body)
                        .map_err(|e| StoreError::Corrupt(format!("malformed person login: {e}")))?;
                    let new_id_lk = lookup_value(
                        &cur_state_lk,
                        LookupDomain::PersonLoginId,
                        mirror.id.as_bytes(),
                    );
                    let new_dec_lk = lookup_value(
                        &cur_state_lk,
                        LookupDomain::PersonDecisionId,
                        body.decision.as_bytes(),
                    );
                    let new_br_lk = lookup_value(
                        &cur_state_lk,
                        LookupDomain::PersonBrowser,
                        body.browser_hash.as_bytes(),
                    );
                    if new_id_lk == old_id_lk && new_dec_lk == old_dec_lk && new_br_lk == old_br_lk
                    {
                        continue;
                    }
                    let row_ek = ctx_bg.epoch_key(row_ep)?;
                    let new_pk = pk_hex(&new_id_lk);
                    mirror.id_lookup = new_pk.clone();
                    mirror.decision_lookup = encode_hex(&new_dec_lk);
                    mirror.browser_lookup = encode_hex(&new_br_lk);
                    let new_wk = rewrap_dk(&row_ek, row_ep, "person_logins", &new_pk, &dk)?;
                    let new_sm = reseal_mirror(&dk, "person_logins", &mirror)?;
                    tx.execute(
                        &format!(
                            "UPDATE {s}.person_logins \
                             SET id_lookup = $2, decision_lookup = $3, browser_lookup = $4, \
                                 wrapped_key = $5, sealed_mirror = $6 \
                             WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[
                            &old_id_lk,
                            &new_id_lk,
                            &new_dec_lk,
                            &new_br_lk,
                            &new_wk,
                            &new_sm,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    batch_updated += 1;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                pass_updated = pass_updated.saturating_add(batch_updated);
                total_updated = total_updated.saturating_add(batch_updated);
                let Some(next_cursor) = last_id_lk else {
                    break;
                };
                cursor = Some(next_cursor);
                if scanned < batch_usize {
                    break;
                }
            }
            if pass_updated == 0 {
                return Ok(total_updated);
            }
        }
        Err(StoreError::Busy)
    })
}

/// Read and authenticate every ordinary (and `move:`) row in `deployment_instances` BEFORE
/// classifying rows as live or stale so a corrupted `heartbeat_at` column can never hide a
/// live incompatible peer or cause a still-serving peer's registration row to be deleted.
pub(super) async fn query_verified_instances_tx(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    db_now: i64,
    live_ttl_ms: i64,
    stale_before: Option<i64>,
) -> Result<(Vec<super::rotation::DeploymentInstance>, Vec<String>), StoreError> {
    let s = ctx.schema().as_str();
    let cutoff = db_now.saturating_sub(live_ttl_ms);
    let rows = tx
        .query(
            &format!(
                "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                        heartbeat_at, wrapped_key, sealed_mirror \
                 FROM {s}.deployment_instances \
                 WHERE NOT pg_catalog.starts_with(instance_id, 'move-receipt:') \
                   AND NOT pg_catalog.starts_with(instance_id, 'host-keys:') \
                   AND NOT pg_catalog.starts_with(instance_id, 'authority:') \
                 ORDER BY instance_id ASC"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut live = Vec::with_capacity(rows.len());
    let mut stale_ids = Vec::new();
    for r in rows {
        let instance_id: String = r.get(0);
        let ep = u64::try_from(r.get::<_, i64>(1))
            .map_err(|_| StoreError::Corrupt("negative deployment_instances epoch".to_owned()))?;
        let binary_version: String = r.get(2);
        let config_digest: String = r.get(3);
        let started_at: i64 = r.get(4);
        let heartbeat_at: i64 = r.get(5);
        let wk: Vec<u8> = r.get(6);
        let sm: Vec<u8> = r.get(7);
        let (_dk, mirror) = open_state_mirror::<super::mirrors::DeploymentInstanceMirror>(
            ctx,
            ep,
            "deployment_instances",
            &instance_id,
            &wk,
            &sm,
        )?;
        mirror.verify(
            &instance_id,
            &binary_version,
            &config_digest,
            started_at,
            heartbeat_at,
        )?;
        let is_move = instance_id.starts_with("move:");
        if is_move || heartbeat_at >= cutoff {
            live.push(super::rotation::DeploymentInstance {
                instance_id,
                binary_version,
                config_digest,
                started_at,
                heartbeat_at,
            });
        } else if let Some(stale_cut) = stale_before
            && heartbeat_at < stale_cut
        {
            stale_ids.push(instance_id);
        }
    }
    Ok((live, stale_ids))
}

/// Verify that `ctx` is a production (non-scratch) `@state` context whose schema matches the
/// naming-key-derived production `@state` schema (using load-only `load_long_lived_key` so a
/// missing `naming` key is never synthesized; Astra B2 + B7), and return its content database
/// Verify that `ctx` targets the production `@state` schema (not scratch) without issuing an
/// extra database query on a separate pooled connection.
pub(crate) fn verify_prod_state_schema(ctx: &PgStateContext) -> Result<(), StoreError> {
    if ctx.key_namespace().is_some() {
        return Err(StoreError::invalid(
            "cannot run production @state operation from a scratch certification context",
        ));
    }
    let naming = match ctx.keyring_call(|| {
        ctx.keyring()
            .load_long_lived_key(crate::keyring::NAMING_KEY)
    }) {
        Ok(key) => key,
        Err(StoreError::NotFound) => {
            return Err(StoreError::invalid(
                "cannot run production @state operation without an existing naming key",
            ));
        }
        Err(err) => return Err(err),
    };
    let prod_schema = crate::schema::SchemaName::for_space(&naming, crate::STATE_SPACE_NAME);
    if prod_schema != *ctx.schema() {
        return Err(StoreError::invalid(
            "cannot run production @state operation from a non-production @state schema",
        ));
    }
    Ok(())
}

/// Verify that `ctx` targets the production `@state` schema and return its PostgreSQL keyring
/// identity without issuing a separate pooled `@state` query.
pub(crate) fn verify_prod_state_schema_and_keyring(
    ctx: &PgStateContext,
) -> Result<crate::keyring::PgKeyringIdentity, StoreError> {
    verify_prod_state_schema(ctx)?;
    let Some(identity) = ctx.keyring_call(|| ctx.keyring().pg_naming_key_fingerprint())? else {
        return Err(StoreError::invalid(
            "operation requires a PostgreSQL keyring".to_owned(),
        ));
    };
    Ok(identity)
}

/// Shared implementation of `retire_prev_state_lookup_key` (and testkit unchecked / hooked
/// variants): validates the production `@state` schema and PostgreSQL keyring identity, pins ONE
/// dedicated [`AuthorityPinnedConn`] advancing and verifying the authority fence, pre-checks
/// `state_lookup_prev` (capturing its exact row identity; Astra B3), reindexes all surviving
/// `@state` rows on THAT SAME pinned connection (re-verifying the exact authority proof inside
/// every batch transaction), invokes `before_delete`, and deletes only that exact
/// `state_lookup_prev` generation under the keyring root lock (Class 2).
pub(crate) fn retire_prev_state_lookup_impl(
    ctx: &PgStateContext,
    keyring_admin: &crate::connect::PgAdminConnection,
    min_retention_ms: i64,
    #[cfg(any(test, feature = "testkit"))] unchecked: bool,
    before_delete: impl FnOnce(),
) -> Result<bool, crate::keyring::StateLookupRetireError> {
    use crate::keyring::StateLookupRetireError;
    let expected_keyring =
        verify_prod_state_schema_and_keyring(ctx).map_err(StateLookupRetireError::known)?;
    let pinned =
        AuthorityPinnedConn::connect_and_advance(ctx).map_err(StateLookupRetireError::known)?;
    let authority = pinned.proof();
    #[cfg(any(test, feature = "testkit"))]
    let maybe_prev = if unchecked {
        crate::keyring::check_prev_state_lookup_retirable_pg_unchecked(
            keyring_admin,
            min_retention_ms,
            &expected_keyring,
            Some(authority),
        )
        .map_err(StateLookupRetireError::known)?
    } else {
        crate::keyring::check_prev_state_lookup_retirable_pg(
            keyring_admin,
            min_retention_ms,
            &expected_keyring,
            Some(authority),
        )
        .map_err(StateLookupRetireError::known)?
    };
    #[cfg(not(any(test, feature = "testkit")))]
    let maybe_prev = crate::keyring::check_prev_state_lookup_retirable_pg(
        keyring_admin,
        min_retention_ms,
        &expected_keyring,
        Some(authority),
    )
    .map_err(StateLookupRetireError::known)?;
    let Some(expected_prev) = maybe_prev else {
        return Ok(false);
    };
    let _ = reindex_usage_lookups_on_pinned(&pinned).map_err(StateLookupRetireError::known)?;
    let _ = reindex_non_usage_state_lookups_on_pinned(&pinned)
        .map_err(StateLookupRetireError::known)?;
    before_delete();
    let keyring_pool = ctx.keyring().backend().pg_pool();
    #[cfg(any(test, feature = "testkit"))]
    if unchecked {
        return crate::keyring::retire_prev_state_lookup_pg_unchecked(
            keyring_admin,
            keyring_pool,
            min_retention_ms,
            &expected_keyring,
            &expected_prev,
            Some(authority),
        );
    }
    crate::keyring::retire_prev_state_lookup_pg(
        keyring_admin,
        keyring_pool,
        min_retention_ms,
        &expected_keyring,
        &expected_prev,
        Some(authority),
    )
}

pub(super) fn verify_peers_compatible(
    self_id: Option<&str>,
    binary_version: &str,
    config_digest: &str,
    peers: &[super::rotation::DeploymentInstance],
) -> Result<(), StoreError> {
    for peer in peers {
        if self_id.is_some_and(|me| me == peer.instance_id) {
            continue;
        }
        if peer.instance_id.starts_with("move:") {
            return Err(StoreError::invalid(format!(
                "deployment.config mismatch: incomplete store-move --state reservation `{}` is active on @state; finish the migration before starting shared hosts",
                peer.instance_id
            )));
        }
        if peer.config_digest != config_digest {
            return Err(StoreError::invalid(format!(
                "deployment.config mismatch: live peer `{}` has config digest {}, this instance has {}",
                peer.instance_id, peer.config_digest, config_digest
            )));
        }
        if !super::rotation::versions_compatible(&peer.binary_version, binary_version) {
            return Err(StoreError::invalid(format!(
                "deployment.config version mismatch: live peer `{}` runs {}, this instance runs {} (must be within one minor release)",
                peer.instance_id, peer.binary_version, binary_version
            )));
        }
    }
    Ok(())
}

pub(super) async fn query_live_instances_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    db_now: i64,
    live_ttl_ms: i64,
) -> Result<Vec<super::rotation::DeploymentInstance>, StoreError> {
    let (live, _) = query_verified_instances_tx(tx, ctx, db_now, live_ttl_ms, None).await?;
    Ok(live)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn upsert_move_reservation_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    instance_id: &str,
    config_digest: &str,
    started_at: i64,
    heartbeat_at: i64,
    move_attempt_token: String,
    pending_move_attempt_token: Option<String>,
    sealed_keyring_token: Option<String>,
) -> Result<(), StoreError> {
    upsert_instance_inner_tx(
        tx,
        ctx,
        epoch,
        instance_id,
        "0.0.0-move",
        config_digest,
        started_at,
        heartbeat_at,
        Some(move_attempt_token),
        pending_move_attempt_token,
        sealed_keyring_token,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn upsert_instance_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    instance_id: &str,
    binary_version: &str,
    config_digest: &str,
    started_at: i64,
    heartbeat_at: i64,
) -> Result<(), StoreError> {
    upsert_instance_inner_tx(
        tx,
        ctx,
        epoch,
        instance_id,
        binary_version,
        config_digest,
        started_at,
        heartbeat_at,
        None,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn upsert_instance_inner_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    instance_id: &str,
    binary_version: &str,
    config_digest: &str,
    started_at: i64,
    heartbeat_at: i64,
    move_attempt_token: Option<String>,
    pending_move_attempt_token: Option<String>,
    sealed_keyring_token: Option<String>,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let ek = ctx.epoch_key(epoch)?;
    let mirror = super::mirrors::DeploymentInstanceMirror {
        instance_id: instance_id.to_owned(),
        binary_version: binary_version.to_owned(),
        config_digest: config_digest.to_owned(),
        started_at,
        heartbeat_at,
        migrated_keys: std::collections::BTreeMap::new(),
        move_attempt_token,
        pending_move_attempt_token,
        sealed_keyring_token,
        fence_seq: None,
        fence_nonce: None,
        pending_fence_nonce: None,
        pending_rotated_keys: std::collections::BTreeMap::new(),
        superseded_receipts: Vec::new(),
        pending_superseded_receipts: Vec::new(),
    };
    let (wk, sm, _) = super::seal_state_row(
        &ek,
        epoch,
        super::rotation::DEPLOYMENT_TABLE,
        instance_id,
        instance_id,
        "sealed_mirror",
        &mirror,
        b"",
        crate::seal::PaddingBucket::Identifier,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.{} \
             (instance_id, epoch, binary_version, config_digest, started_at, heartbeat_at, \
              wrapped_key, sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             ON CONFLICT (instance_id) DO UPDATE SET \
                 epoch = EXCLUDED.epoch, \
                 binary_version = EXCLUDED.binary_version, \
                 config_digest = EXCLUDED.config_digest, \
                 started_at = EXCLUDED.started_at, \
                 heartbeat_at = EXCLUDED.heartbeat_at, \
                 wrapped_key = EXCLUDED.wrapped_key, \
                 sealed_mirror = EXCLUDED.sealed_mirror",
            super::rotation::DEPLOYMENT_TABLE
        ),
        &[
            &instance_id,
            &epoch_i64,
            &binary_version,
            &config_digest,
            &started_at,
            &heartbeat_at,
            &wk,
            &sm,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn update_instance_heartbeat_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    instance_id: &str,
    binary_version: &str,
    config_digest: &str,
    started_at: i64,
    heartbeat_at: i64,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let ek = ctx.epoch_key(epoch)?;
    let mirror = super::mirrors::DeploymentInstanceMirror {
        instance_id: instance_id.to_owned(),
        binary_version: binary_version.to_owned(),
        config_digest: config_digest.to_owned(),
        started_at,
        heartbeat_at,
        migrated_keys: std::collections::BTreeMap::new(),
        move_attempt_token: None,
        pending_move_attempt_token: None,
        sealed_keyring_token: None,
        fence_seq: None,
        fence_nonce: None,
        pending_fence_nonce: None,
        pending_rotated_keys: std::collections::BTreeMap::new(),
        superseded_receipts: Vec::new(),
        pending_superseded_receipts: Vec::new(),
    };
    let (wk, sm, _) = super::seal_state_row(
        &ek,
        epoch,
        super::rotation::DEPLOYMENT_TABLE,
        instance_id,
        instance_id,
        "sealed_mirror",
        &mirror,
        b"",
        crate::seal::PaddingBucket::Identifier,
    )?;
    let updated = tx
        .execute(
            &format!(
                "UPDATE {s}.{} \
                 SET epoch = $2, heartbeat_at = $3, wrapped_key = $4, sealed_mirror = $5 \
                 WHERE instance_id OPERATOR(pg_catalog.=) $1",
                super::rotation::DEPLOYMENT_TABLE
            ),
            &[&instance_id, &epoch_i64, &heartbeat_at, &wk, &sm],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if updated == 0 {
        return Err(StoreError::invalid(format!(
            "shared deployment instance `{instance_id}` registration is missing; lease lost"
        )));
    }
    Ok(())
}
