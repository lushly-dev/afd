//! Per-table row counting and batch rewrapping for `@state` epoch rotation (section 4.7 & 5.3).

use std::collections::HashMap;
use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::connect::{PgAdminConnection, PgDedicatedConnection};
use crate::error::map_pg_error;
use crate::keyring::abort_host_key_move_admin_bound;
use crate::mirrors::composite_row_pk;
use crate::schema::{STATE_SPACE_NAME, SchemaName};
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, encode_hex, lookup_value,
    seal_mirror, wrap_data_key,
};

use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::PgStateContext;
use super::mirrors::{
    CursorMirror, DeploymentInstanceMirror, EventHeadMirror, EventMirror, JournalMirror,
    LimitByteMirror, LimitHitMirror, NonceMirror, PersonDecisionCols, PersonDecisionMirror,
    PersonLoginCols, PersonLoginMirror, TaskCols, TaskMirror, UsageDropMirror, UsageEventMirror,
};
use super::person::pair_bytes;
use super::person_rows::StoredLoginRecord;
use super::schema::STATE_EPOCH_TABLES;
use super::{
    lock_state_head, open_state_identifier, open_state_mirror, open_state_value, pk_hex,
    query_clock_ms_tx,
};

pub(crate) const STATE_MOVE_DATA_TABLES: [&str; 12] = [
    "event_heads",
    "journal",
    "events",
    "cursors",
    "nonces",
    "limit_hits",
    "limit_bytes",
    "person_decisions",
    "person_logins",
    "tasks",
    "usage_events",
    "usage_drops",
];

const OPEN_EVENT_MARKER: &[u8] = b"open";
const DEPLOYMENT_TABLE: &str = "deployment_instances";

pub(super) fn rewrap_dk(
    new_ek: &EpochKey,
    target: u64,
    table: &str,
    row_pk: impl AsRef<[u8]>,
    dk: &DataKey,
) -> Result<Vec<u8>, StoreError> {
    wrap_data_key(new_ek, STATE_SPACE_NAME, target, table, row_pk.as_ref(), dk)
}

pub(super) fn reseal_mirror<M: serde::Serialize>(
    dk: &DataKey,
    table: &str,
    mirror: &M,
) -> Result<Vec<u8>, StoreError> {
    Ok(seal_mirror(dk, STATE_SPACE_NAME, table, AAD_VERSION_V2, mirror)?.0)
}

pub(crate) async fn count_state_rows_on_epoch(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    epoch: u64,
) -> Result<u64, StoreError> {
    let s = schema.as_str();
    let ep_i64 = i64::try_from(epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
    let mut total = 0_u64;
    for table in STATE_EPOCH_TABLES {
        let extra = if *table == DEPLOYMENT_TABLE {
            " AND instance_id OPERATOR(pg_catalog.<>) 'authority:init'"
        } else {
            ""
        };
        let count: i64 = tx
            .query_one(
                &format!(
                    "SELECT pg_catalog.count(*) FROM {s}.{table} \
                     WHERE epoch OPERATOR(pg_catalog.=) $1{extra}"
                ),
                &[&ep_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        total = total.saturating_add(u64::try_from(count).unwrap_or(0));
    }
    Ok(total)
}

pub(crate) async fn count_state_rows_below_epoch(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    target_epoch: u64,
) -> Result<u64, StoreError> {
    let s = schema.as_str();
    let target_i64 =
        i64::try_from(target_epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
    let mut total = 0_u64;
    for table in STATE_EPOCH_TABLES {
        let extra = if *table == DEPLOYMENT_TABLE {
            " AND instance_id OPERATOR(pg_catalog.<>) 'authority:init'"
        } else {
            ""
        };
        let count: i64 = tx
            .query_one(
                &format!(
                    "SELECT pg_catalog.count(*) FROM {s}.{table} \
                     WHERE epoch OPERATOR(pg_catalog.<) $1{extra}"
                ),
                &[&target_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        total = total.saturating_add(u64::try_from(count).unwrap_or(0));
    }
    Ok(total)
}

#[allow(clippy::too_many_lines)]
pub(crate) async fn rewrap_state_batch(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    keys: &HashMap<u64, (EpochKey, LookupKey)>,
    target: u64,
    batch_limit: u32,
) -> Result<u64, StoreError> {
    let Some((new_ek, new_lk)) = keys.get(&target) else {
        return Err(StoreError::EpochMissing { epoch: target });
    };
    let s = ctx.schema().as_str();
    let target_i64 =
        i64::try_from(target).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let mut budget = u64::from(batch_limit);
    let mut moved = 0_u64;

    macro_rules! take_budget {
        () => {{
            if budget == 0 {
                return Ok(moved);
            }
            i64::try_from(budget).unwrap_or(i64::MAX)
        }};
    }

    // 1. event_heads
    {
        let lim = take_budget!();
        let rows = tx
            .query(
                &format!(
                    "SELECT space_lookup, epoch, last_event_seq, last_journal_seq, \
                            wrapped_key, sealed_mirror, updated_at \
                     FROM {s}.event_heads WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let old_sl: Vec<u8> = r.get(0);
            let old_ep = u64::try_from(r.get::<_, i64>(1))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let last_ev = u64::try_from(r.get::<_, i64>(2))
                .map_err(|_| StoreError::Corrupt("negative last_event_seq".to_owned()))?;
            let last_j = u64::try_from(r.get::<_, i64>(3))
                .map_err(|_| StoreError::Corrupt("negative last_journal_seq".to_owned()))?;
            let wk: Vec<u8> = r.get(4);
            let sm: Vec<u8> = r.get(5);
            let upd: i64 = r.get(6);
            let (dk, mut mirror) = open_state_mirror::<EventHeadMirror>(
                ctx,
                old_ep,
                "event_heads",
                &encode_hex(&old_sl),
                &wk,
                &sm,
            )?;
            mirror.verify(&old_sl, last_ev, last_j, upd)?;
            let new_sl = lookup_value(new_lk, LookupDomain::Space, mirror.space.as_bytes());
            let new_pk = encode_hex(&new_sl);
            mirror.space_lookup = new_pk.clone();
            let new_wk = rewrap_dk(new_ek, target, "event_heads", &new_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "event_heads", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.event_heads SET space_lookup = $2, epoch = $3, \
                         wrapped_key = $4, sealed_mirror = $5 \
                     WHERE space_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[&old_sl, &new_sl, &target_i64, &new_wk, &new_sm],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 2. journal
    {
        let lim = take_budget!();
        let rows = tx
            .query(
                &format!(
                    "SELECT seq, epoch, trace_id, at_ms, wrapped_key, sealed_mirror \
                     FROM {s}.journal WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let seq_i64: i64 = r.get(0);
            let seq = u64::try_from(seq_i64)
                .map_err(|_| StoreError::Corrupt("negative journal seq".to_owned()))?;
            let old_ep = u64::try_from(r.get::<_, i64>(1))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let trace_id: Option<String> = r.get(2);
            let at_ms: i64 = r.get(3);
            let wk: Vec<u8> = r.get(4);
            let sm: Vec<u8> = r.get(5);
            let row_pk = seq.to_string();
            let (dk, mirror) =
                open_state_mirror::<JournalMirror>(ctx, old_ep, "journal", &row_pk, &wk, &sm)?;
            mirror.verify(seq, trace_id.as_deref(), at_ms)?;
            let new_wk = rewrap_dk(new_ek, target, "journal", &row_pk, &dk)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.journal SET epoch = $2, wrapped_key = $3 \
                     WHERE seq OPERATOR(pg_catalog.=) $1"
                ),
                &[&seq_i64, &target_i64, &new_wk],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 3. events
    {
        let lim = take_budget!();
        let rows = tx
            .query(
                &format!(
                    "SELECT space_lookup, seq, journal_seq, epoch, trace_id, at_ms, access, \
                            wrapped_key, sealed_mirror \
                     FROM {s}.events WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let old_sl: Vec<u8> = r.get(0);
            let seq_i64: i64 = r.get(1);
            let seq = u64::try_from(seq_i64)
                .map_err(|_| StoreError::Corrupt("negative event seq".to_owned()))?;
            let jseq = u64::try_from(r.get::<_, i64>(2))
                .map_err(|_| StoreError::Corrupt("negative journal_seq".to_owned()))?;
            let old_ep = u64::try_from(r.get::<_, i64>(3))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let trace_id: Option<String> = r.get(4);
            let at_ms: i64 = r.get(5);
            let old_access: Vec<Vec<u8>> = r.get(6);
            let wk: Vec<u8> = r.get(7);
            let sm: Vec<u8> = r.get(8);
            let old_pk = composite_row_pk(&[&old_sl, &seq.to_be_bytes()]);
            let (dk, mut mirror) =
                open_state_mirror::<EventMirror>(ctx, old_ep, "events", &old_pk, &wk, &sm)?;
            mirror.verify(&old_sl, seq, jseq, trace_id.as_deref(), at_ms, &old_access)?;
            let new_sl = lookup_value(new_lk, LookupDomain::Space, mirror.space.as_bytes());
            let new_access: Vec<Vec<u8>> = match &mirror.access_tokens {
                None => vec![lookup_value(
                    new_lk,
                    LookupDomain::OpenEvent,
                    OPEN_EVENT_MARKER,
                )],
                Some(tokens) => tokens
                    .iter()
                    .map(|t| lookup_value(new_lk, LookupDomain::AccessToken, t.as_bytes()))
                    .collect(),
            };
            mirror.space_lookup = encode_hex(&new_sl);
            mirror.access_lookups = new_access.iter().map(|b| encode_hex(b)).collect();
            let new_pk = composite_row_pk(&[&new_sl, &seq.to_be_bytes()]);
            let new_wk = rewrap_dk(new_ek, target, "events", &new_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "events", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.events SET space_lookup = $3, epoch = $4, access = $5, \
                         wrapped_key = $6, sealed_mirror = $7 \
                     WHERE space_lookup OPERATOR(pg_catalog.=) $1 \
                       AND seq OPERATOR(pg_catalog.=) $2"
                ),
                &[
                    &old_sl,
                    &seq_i64,
                    &new_sl,
                    &target_i64,
                    &new_access,
                    &new_wk,
                    &new_sm,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 4. cursors
    {
        let lim = take_budget!();
        let rows = tx
            .query(
                &format!(
                    "SELECT space_lookup, key_lookup, epoch, updated_at, wrapped_key, sealed_mirror \
                     FROM {s}.cursors WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let old_sl: Vec<u8> = r.get(0);
            let old_kl: Vec<u8> = r.get(1);
            let old_ep = u64::try_from(r.get::<_, i64>(2))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let upd: i64 = r.get(3);
            let wk: Vec<u8> = r.get(4);
            let sm: Vec<u8> = r.get(5);
            let old_pk = composite_row_pk(&[&old_sl, &old_kl]);
            let (dk, mut mirror) =
                open_state_mirror::<CursorMirror>(ctx, old_ep, "cursors", &old_pk, &wk, &sm)?;
            mirror.verify(&old_sl, &old_kl, upd)?;
            let new_sl = lookup_value(new_lk, LookupDomain::Space, mirror.space.as_bytes());
            let new_kl = lookup_value(new_lk, LookupDomain::CursorKey, mirror.key.as_bytes());
            mirror.space_lookup = encode_hex(&new_sl);
            mirror.key_lookup = encode_hex(&new_kl);
            let new_pk = composite_row_pk(&[&new_sl, &new_kl]);
            let new_wk = rewrap_dk(new_ek, target, "cursors", &new_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "cursors", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.cursors SET space_lookup = $3, key_lookup = $4, epoch = $5, \
                         wrapped_key = $6, sealed_mirror = $7 \
                     WHERE space_lookup OPERATOR(pg_catalog.=) $1 \
                       AND key_lookup OPERATOR(pg_catalog.=) $2"
                ),
                &[
                    &old_sl,
                    &old_kl,
                    &new_sl,
                    &new_kl,
                    &target_i64,
                    &new_wk,
                    &new_sm,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 5. nonces
    {
        let lim = take_budget!();
        let rows = tx
            .query(
                &format!(
                    "SELECT key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
                     FROM {s}.nonces WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let kl: Vec<u8> = r.get(0);
            let old_ep = u64::try_from(r.get::<_, i64>(1))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let at_ms: i64 = r.get(2);
            let exp: i64 = r.get(3);
            let wk: Vec<u8> = r.get(4);
            let sm: Vec<u8> = r.get(5);
            let row_pk = pk_hex(&kl);
            let (dk, mirror) =
                open_state_mirror::<NonceMirror>(ctx, old_ep, "nonces", &row_pk, &wk, &sm)?;
            mirror.verify(&kl, at_ms, exp)?;
            let new_wk = rewrap_dk(new_ek, target, "nonces", &row_pk, &dk)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.nonces SET epoch = $2, wrapped_key = $3 \
                     WHERE key_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[&kl, &target_i64, &new_wk],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 6. limit_hits (also re-keys `key_lookup` under current `state_lookup`)
    {
        let lim = take_budget!();
        let (cur_state_lk, _) = ctx.state_lookup_keys_consistent()?;
        let rows = tx
            .query(
                &format!(
                    "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                            sealed_key \
                     FROM {s}.limit_hits WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let id: i64 = r.get(0);
            let old_kl: Vec<u8> = r.get(1);
            let old_ep = u64::try_from(r.get::<_, i64>(2))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let at_ms: i64 = r.get(3);
            let exp: i64 = r.get(4);
            let wk: Vec<u8> = r.get(5);
            let sm: Vec<u8> = r.get(6);
            let sk: Vec<u8> = r.get(7);
            let row_pk = id.to_string();
            let (dk, mut mirror) =
                open_state_mirror::<LimitHitMirror>(ctx, old_ep, "limit_hits", &row_pk, &wk, &sm)?;
            mirror.verify(id, &old_kl, at_ms, exp)?;
            let raw_key = open_state_identifier(&dk, "limit_hits", &row_pk, "sealed_key", &sk)?;
            let new_kl = lookup_value(&cur_state_lk, LookupDomain::LimitKey, &raw_key);
            mirror.key_lookup = encode_hex(&new_kl);
            let new_wk = rewrap_dk(new_ek, target, "limit_hits", &row_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "limit_hits", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.limit_hits \
                     SET key_lookup = $2, epoch = $3, wrapped_key = $4, sealed_mirror = $5 \
                     WHERE id OPERATOR(pg_catalog.=) $1"
                ),
                &[&id, &new_kl, &target_i64, &new_wk, &new_sm],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 7. limit_bytes (also re-keys `key_lookup` under current `state_lookup`)
    {
        let lim = take_budget!();
        let (cur_state_lk, _) = ctx.state_lookup_keys_consistent()?;
        let rows = tx
            .query(
                &format!(
                    "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                            sealed_key \
                     FROM {s}.limit_bytes WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let id: i64 = r.get(0);
            let old_kl: Vec<u8> = r.get(1);
            let old_ep = u64::try_from(r.get::<_, i64>(2))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let at_ms: i64 = r.get(3);
            let exp: i64 = r.get(4);
            let wk: Vec<u8> = r.get(5);
            let sm: Vec<u8> = r.get(6);
            let sk: Vec<u8> = r.get(7);
            let row_pk = id.to_string();
            let (dk, mut mirror) = open_state_mirror::<LimitByteMirror>(
                ctx,
                old_ep,
                "limit_bytes",
                &row_pk,
                &wk,
                &sm,
            )?;
            mirror.verify(id, &old_kl, at_ms, exp)?;
            let raw_key = open_state_identifier(&dk, "limit_bytes", &row_pk, "sealed_key", &sk)?;
            let new_kl = lookup_value(&cur_state_lk, LookupDomain::LimitKey, &raw_key);
            mirror.key_lookup = encode_hex(&new_kl);
            let new_wk = rewrap_dk(new_ek, target, "limit_bytes", &row_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "limit_bytes", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.limit_bytes \
                     SET key_lookup = $2, epoch = $3, wrapped_key = $4, sealed_mirror = $5 \
                     WHERE id OPERATOR(pg_catalog.=) $1"
                ),
                &[&id, &new_kl, &target_i64, &new_wk, &new_sm],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 8. person_decisions (also re-keys `id_lookup` under current `state_lookup`)
    {
        let lim = take_budget!();
        let (cur_state_lk, _) = ctx.state_lookup_keys_consistent()?;
        let rows = tx
            .query(
                &format!(
                    "SELECT id_lookup, call_lookup, subject_lookup, epoch, status, created_ms, \
                            expires_ms, decided_ms, wrapped_key, sealed_mirror \
                     FROM {s}.person_decisions WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let old_id_lk: Vec<u8> = r.get(0);
            let old_call: Vec<u8> = r.get(1);
            let old_subj: Vec<u8> = r.get(2);
            let old_ep = u64::try_from(r.get::<_, i64>(3))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let status: String = r.get(4);
            let created_ms: i64 = r.get(5);
            let expires_ms: i64 = r.get(6);
            let decided_ms: Option<i64> = r.get(7);
            let wk: Vec<u8> = r.get(8);
            let sm: Vec<u8> = r.get(9);
            let old_pk = pk_hex(&old_id_lk);
            let (dk, mut mirror) = open_state_mirror::<PersonDecisionMirror>(
                ctx,
                old_ep,
                "person_decisions",
                &old_pk,
                &wk,
                &sm,
            )?;
            mirror.verify(PersonDecisionCols {
                id_lookup: &old_id_lk,
                call_lookup: &old_call,
                subject_lookup: &old_subj,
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
            let new_pk = pk_hex(&new_id_lk);
            let new_call = lookup_value(
                new_lk,
                LookupDomain::PersonCall,
                &pair_bytes(&mirror.command, &mirror.input_digest),
            );
            let new_subj = lookup_value(
                new_lk,
                LookupDomain::PersonSubject,
                &pair_bytes(&mirror.namespace, &mirror.subject),
            );
            mirror.id_lookup = new_pk.clone();
            mirror.call_lookup = encode_hex(&new_call);
            mirror.subject_lookup = encode_hex(&new_subj);
            let new_wk = rewrap_dk(new_ek, target, "person_decisions", &new_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "person_decisions", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.person_decisions \
                     SET id_lookup = $2, call_lookup = $3, subject_lookup = $4, \
                         epoch = $5, wrapped_key = $6, sealed_mirror = $7 \
                     WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[
                    &old_id_lk,
                    &new_id_lk,
                    &new_call,
                    &new_subj,
                    &target_i64,
                    &new_wk,
                    &new_sm,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 9. person_logins (also re-keys `id_lookup`/`decision_lookup`/`browser_lookup` under current
    // `state_lookup`)
    {
        let lim = take_budget!();
        let (cur_state_lk, _) = ctx.state_lookup_keys_consistent()?;
        let rows = tx
            .query(
                &format!(
                    "SELECT id_lookup, decision_lookup, browser_lookup, kind_lookup, epoch, \
                            status, created_ms, expires_ms, wrapped_key, sealed_mirror, \
                            sealed_body \
                     FROM {s}.person_logins WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let old_id_lk: Vec<u8> = r.get(0);
            let old_dec_lk: Vec<u8> = r.get(1);
            let old_br_lk: Vec<u8> = r.get(2);
            let old_kind: Vec<u8> = r.get(3);
            let old_ep = u64::try_from(r.get::<_, i64>(4))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let status: String = r.get(5);
            let created_ms: i64 = r.get(6);
            let expires_ms: i64 = r.get(7);
            let wk: Vec<u8> = r.get(8);
            let sm: Vec<u8> = r.get(9);
            let sb: Vec<u8> = r.get(10);
            let old_pk = pk_hex(&old_id_lk);
            let (dk, mut mirror) = open_state_mirror::<PersonLoginMirror>(
                ctx,
                old_ep,
                "person_logins",
                &old_pk,
                &wk,
                &sm,
            )?;
            mirror.verify(PersonLoginCols {
                id_lookup: &old_id_lk,
                decision_lookup: &old_dec_lk,
                browser_lookup: &old_br_lk,
                kind_lookup: &old_kind,
                status: &status,
                created_ms,
                expires_ms,
            })?;
            let raw_body = open_state_value(&dk, "person_logins", &mirror.id, "sealed_body", &sb)?;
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
            let new_pk = pk_hex(&new_id_lk);
            let kind_tag: &[u8] = if mirror.is_list_login {
                b"list"
            } else {
                b"decision"
            };
            let new_kind = lookup_value(new_lk, LookupDomain::PersonLoginKind, kind_tag);
            mirror.id_lookup = new_pk.clone();
            mirror.decision_lookup = encode_hex(&new_dec_lk);
            mirror.browser_lookup = encode_hex(&new_br_lk);
            mirror.kind_lookup = encode_hex(&new_kind);
            let new_wk = rewrap_dk(new_ek, target, "person_logins", &new_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "person_logins", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.person_logins \
                     SET id_lookup = $2, decision_lookup = $3, browser_lookup = $4, \
                         kind_lookup = $5, epoch = $6, wrapped_key = $7, sealed_mirror = $8 \
                     WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[
                    &old_id_lk,
                    &new_id_lk,
                    &new_dec_lk,
                    &new_br_lk,
                    &new_kind,
                    &target_i64,
                    &new_wk,
                    &new_sm,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 10. tasks (re-keys epoch `owner_lookup`/`status_lookup` AND current `state_lookup`
    // `id_lookup` so retained 60-day tasks never lose lookup or duplicate-ID checks across
    // `state_lookup` rotations).
    {
        let lim = take_budget!();
        let (cur_state_lk, _) = ctx.state_lookup_keys_consistent()?;
        let rows = tx
            .query(
                &format!(
                    "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                            expires_ms, lease_until_ms, wrapped_key, sealed_mirror \
                     FROM {s}.tasks WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let old_id_lk: Vec<u8> = r.get(0);
            let ow_lk: Vec<u8> = r.get(1);
            let old_ep = u64::try_from(r.get::<_, i64>(2))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let old_status: Vec<u8> = r.get(3);
            let created_ms: i64 = r.get(4);
            let updated_ms: i64 = r.get(5);
            let expires_ms: i64 = r.get(6);
            let lease_until_ms: Option<i64> = r.get(7);
            let wk: Vec<u8> = r.get(8);
            let sm: Vec<u8> = r.get(9);
            let old_pk = pk_hex(&old_id_lk);
            let (dk, mut mirror) =
                open_state_mirror::<TaskMirror>(ctx, old_ep, "tasks", &old_pk, &wk, &sm)?;
            mirror.verify(TaskCols {
                id_lookup: &old_id_lk,
                owner_lookup: &ow_lk,
                status_lookup: &old_status,
                created_ms,
                updated_ms,
                expires_ms,
                lease_until_ms,
            })?;
            let new_id_lk = lookup_value(&cur_state_lk, LookupDomain::TaskId, mirror.id.as_bytes());
            let new_pk = pk_hex(&new_id_lk);
            let new_owner = lookup_value(
                new_lk,
                LookupDomain::TaskOwner,
                mirror.owner_digest.as_bytes(),
            );
            let new_status =
                lookup_value(new_lk, LookupDomain::TaskStatus, mirror.status.as_bytes());
            mirror.id_lookup = new_pk.clone();
            mirror.owner_lookup = encode_hex(&new_owner);
            mirror.status_lookup = encode_hex(&new_status);
            let new_wk = rewrap_dk(new_ek, target, "tasks", &new_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "tasks", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.tasks SET id_lookup = $2, owner_lookup = $3, epoch = $4, \
                         status_lookup = $5, wrapped_key = $6, sealed_mirror = $7 \
                     WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[
                    &old_id_lk,
                    &new_id_lk,
                    &new_owner,
                    &target_i64,
                    &new_status,
                    &new_wk,
                    &new_sm,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 11. usage_events (re-keys epoch `owner_lookup` AND current `state_lookup` `id_lookup` /
    // `task_lookup` so retained 400-day rows never lose deduplication or task-creation lookup
    // across `state_lookup` rotations).
    {
        let lim = take_budget!();
        let (cur_state_lk, _) = ctx.state_lookup_keys_consistent()?;
        let rows = tx
            .query(
                &format!(
                    "SELECT seq, id_lookup, owner_lookup, task_lookup, epoch, at_ms, \
                            wrapped_key, sealed_mirror \
                     FROM {s}.usage_events WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut decoded = Vec::with_capacity(rows.len());
        for r in rows {
            let seq_i64: i64 = r.get(0);
            let old_id_lk: Vec<u8> = r.get(1);
            let old_owner: Option<Vec<u8>> = r.get(2);
            let old_task_lk: Option<Vec<u8>> = r.get(3);
            let old_ep = u64::try_from(r.get::<_, i64>(4))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let at_ms: i64 = r.get(5);
            let wk: Vec<u8> = r.get(6);
            let sm: Vec<u8> = r.get(7);
            let old_pk = pk_hex(&old_id_lk);
            let (dk, mirror) = open_state_mirror::<UsageEventMirror>(
                ctx,
                old_ep,
                "usage_events",
                &old_pk,
                &wk,
                &sm,
            )?;
            mirror.verify(
                seq_i64,
                &old_id_lk,
                old_owner.as_deref(),
                old_task_lk.as_deref(),
                at_ms,
            )?;
            decoded.push((seq_i64, dk, mirror, old_task_lk));
        }
        // Acquire `usage-id:<id>` locks in ascending `mirror.id` order to match
        // `PgUsageStore::append` and avoid deadlocks under concurrent appends.
        decoded.sort_by(|a, b| a.2.id.cmp(&b.2.id).then_with(|| a.0.cmp(&b.0)));
        for (seq_i64, dk, mut mirror, old_task_lk) in decoded {
            let (lk1, lk2) = ctx.secret_advisory_lock_key("usage-id", &mirror.id)?;
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                &[&lk1, &lk2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let new_id_lk =
                lookup_value(&cur_state_lk, LookupDomain::UsageId, mirror.id.as_bytes());
            let new_owner = mirror
                .principal
                .as_deref()
                .map(|p| lookup_value(new_lk, LookupDomain::Owner, p.as_bytes()));
            let new_task_lk = match mirror.task_key_hex.as_deref() {
                Some(hex_str) => {
                    let raw = decode_hex(hex_str).ok_or_else(|| {
                        StoreError::Corrupt("malformed task_key_hex in UsageEventMirror".to_owned())
                    })?;
                    Some(lookup_value(&cur_state_lk, LookupDomain::UsageTask, &raw))
                }
                None => old_task_lk,
            };
            let new_pk = pk_hex(&new_id_lk);
            mirror.id_lookup = new_pk.clone();
            mirror.owner_lookup = new_owner.as_deref().map(encode_hex);
            mirror.task_lookup = new_task_lk.as_deref().map(encode_hex);
            let new_wk = rewrap_dk(new_ek, target, "usage_events", &new_pk, &dk)?;
            let new_sm = reseal_mirror(&dk, "usage_events", &mirror)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.usage_events \
                     SET id_lookup = $2, owner_lookup = $3, task_lookup = $4, \
                         epoch = $5, wrapped_key = $6, sealed_mirror = $7 \
                     WHERE seq OPERATOR(pg_catalog.=) $1"
                ),
                &[
                    &seq_i64,
                    &new_id_lk,
                    &new_owner,
                    &new_task_lk,
                    &target_i64,
                    &new_wk,
                    &new_sm,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 12. usage_drops
    {
        let lim = take_budget!();
        let rows = tx
            .query(
                &format!(
                    "SELECT minute_ms, epoch, wrapped_key, sealed_mirror \
                     FROM {s}.usage_drops WHERE epoch OPERATOR(pg_catalog.<) $1 LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let minute_ms: i64 = r.get(0);
            let old_ep = u64::try_from(r.get::<_, i64>(1))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let wk: Vec<u8> = r.get(2);
            let sm: Vec<u8> = r.get(3);
            let row_pk = minute_ms.to_string();
            let (dk, mirror) = open_state_mirror::<UsageDropMirror>(
                ctx,
                old_ep,
                "usage_drops",
                &row_pk,
                &wk,
                &sm,
            )?;
            mirror.verify(minute_ms)?;
            let new_wk = rewrap_dk(new_ek, target, "usage_drops", &row_pk, &dk)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.usage_drops SET epoch = $2, wrapped_key = $3 \
                     WHERE minute_ms OPERATOR(pg_catalog.=) $1"
                ),
                &[&minute_ms, &target_i64, &new_wk],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            budget -= 1;
            moved += 1;
        }
    }

    // 13. deployment_instances
    {
        let lim = take_budget!();
        let rows = tx
            .query(
                &format!(
                    "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                            heartbeat_at, wrapped_key, sealed_mirror \
                     FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE epoch OPERATOR(pg_catalog.<) $1 \
                       AND instance_id OPERATOR(pg_catalog.<>) 'authority:init' LIMIT $2"
                ),
                &[&target_i64, &lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rows {
            let instance_id: String = r.get(0);
            let old_ep = u64::try_from(r.get::<_, i64>(1))
                .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()))?;
            let ver: String = r.get(2);
            let dig: String = r.get(3);
            let started_at: i64 = r.get(4);
            let heartbeat_at: i64 = r.get(5);
            let wk: Vec<u8> = r.get(6);
            let sm: Vec<u8> = r.get(7);
            let (dk, mirror) = open_state_mirror::<DeploymentInstanceMirror>(
                ctx,
                old_ep,
                DEPLOYMENT_TABLE,
                &instance_id,
                &wk,
                &sm,
            )?;
            mirror.verify(&instance_id, &ver, &dig, started_at, heartbeat_at)?;
            let new_wk = rewrap_dk(new_ek, target, DEPLOYMENT_TABLE, &instance_id, &dk)?;
            tx.execute(
                &format!(
                    "UPDATE {s}.{DEPLOYMENT_TABLE} SET epoch = $2, wrapped_key = $3 \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1"
                ),
                &[&instance_id, &target_i64, &new_wk],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            moved += 1;
        }
    }

    Ok(moved)
}

/// Shared session-level advisory lock held on a dedicated PostgreSQL connection while a starting
/// shared host loads or mints `host:*` keyring entries. Mutually exclusive with
/// `PgStateKeyAdmin::reserve_for_state_move` (which takes the matching exclusive xact lock before
/// verifying emptiness and inserting `move:<id>`). Process death releases the session lock
/// automatically, and elapsed time can never expire it.
#[must_use = "dropping StartupKeyLoadFence releases the startup key-load lock"]
pub struct StartupKeyLoadFence {
    conn: Option<PgDedicatedConnection>,
    key: (i32, i32),
}

impl std::fmt::Debug for StartupKeyLoadFence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StartupKeyLoadFence")
            .field("active", &self.conn.is_some())
            .finish()
    }
}

impl StartupKeyLoadFence {
    /// Acquire the shared session lock on a dedicated connection, verify `@state` primary
    /// authority + `authority:fence` on that lock-owning connection, and verify no `move:*`
    /// reservation is active on `@state`.
    pub(crate) fn acquire(ctx: &PgStateContext) -> Result<Self, StoreError> {
        let s = ctx.schema().as_str().to_owned();
        let key = startup_key_load_lock_key(&s);
        let (k1, k2) = key;
        let check_authority = ctx.key_namespace().is_none();
        let conn = ctx.pool().connect_dedicated()?;
        let peer_ip = conn.peer_ip();
        let ctx_bg = ctx.clone();
        let res: Result<(), StoreError> = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            client
                .query_one(
                    "SELECT pg_catalog.pg_advisory_lock_shared($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let check_res: Result<(), StoreError> = async {
                // READ COMMITTED: avoid pinning snapshot before `{s}:deployment-instances` (#4101).
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                if check_authority {
                    let (dk1, dk2) = advisory_lock_key(
                        AdvisoryNamespace::StateOp,
                        &format!("{s}:deployment-instances"),
                    );
                    tx.query_one(
                        "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                        &[&dk1, &dk2],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    let _ =
                        super::authority::verify_authority_fence_on_tx(&tx, &ctx_bg, peer_ip)
                            .await?;
                }
                let active_move: Option<String> = tx
                    .query_opt(
                        &format!(
                            "SELECT instance_id FROM {s}.{DEPLOYMENT_TABLE} \
                             WHERE pg_catalog.starts_with(instance_id, 'move:') \
                             ORDER BY instance_id ASC LIMIT 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .map(|r| r.get(0));
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                if let Some(move_id) = active_move {
                    return Err(StoreError::invalid(format!(
                        "deployment.config mismatch: incomplete store-move --state reservation `{move_id}` is active on @state; finish the migration before starting shared hosts"
                    )));
                }
                Ok(())
            }
            .await;
            if let Err(err) = check_res {
                let _ = client
                    .query_one(
                        "SELECT pg_catalog.pg_advisory_unlock_shared($1, $2)",
                        &[&k1, &k2],
                    )
                    .await;
                return Err(err);
            }
            Ok(())
        });
        res?;
        Ok(Self {
            conn: Some(conn),
            key,
        })
    }

    /// Explicitly unlock the shared session advisory lock and close the dedicated connection.
    pub fn release(mut self) {
        self.unlock_now();
    }

    fn unlock_now(&mut self) {
        if let Some(conn) = self.conn.take() {
            let (k1, k2) = self.key;
            let _ = conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                let _ = client
                    .query_one(
                        "SELECT pg_catalog.pg_advisory_unlock_shared($1, $2)",
                        &[&k1, &k2],
                    )
                    .await;
                Ok(())
            });
        }
    }
}

impl Drop for StartupKeyLoadFence {
    fn drop(&mut self) {
        self.unlock_now();
    }
}

/// Ownership summary for a `store-move --state` `move_id` across `@state` and the keyring.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateMoveOwnership {
    /// Whether `@state.deployment_instances` currently holds `move:<move_id>`.
    pub state_reserved_by_us: bool,
    /// Whether the keyring's `move_reservations` currently holds `move_id` (open, sealed, or cleaning).
    pub keyring_reserved_by_us: bool,
    /// Whether the keyring's `move_reservations` is already **sealed** or **cleaning** for `move_id`.
    pub keyring_sealed_for_us: bool,
    /// Whether `@state.deployment_instances` already holds `move-receipt:<move_id>`.
    pub receipt_exists_for_us: bool,
    /// Whether the keyring already contains any `host:*` long-lived key.
    pub keyring_has_host_keys: bool,
}

/// Summary of work performed by [`super::PgStateKeyAdmin::abort_state_move_reservation`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateMoveAbortReport {
    /// Whether partial `@state` tables and `move:<move_id>` were cleaned up.
    pub cleared_target: bool,
    /// Whether the keyring reservation (and any partial `host:*` keys) were cleaned up.
    pub cleared_keyring: bool,
    /// Number of partial `host:*` keyring entries deleted (via keyring admin connection).
    pub removed_host_keys: u64,
}

pub(crate) fn verify_deployment_marker_row(
    ctx: &PgStateContext,
    row: &tokio_postgres::Row,
    expected_id: &str,
    expected_version: &str,
    expected_digest: Option<&str>,
) -> Result<DeploymentInstanceMirror, StoreError> {
    let inst_id: String = row.get(0);
    let ep = u64::try_from(row.get::<_, i64>(1))
        .map_err(|_| StoreError::Corrupt("negative deployment marker epoch".to_owned()))?;
    let ver: String = row.get(2);
    let dig: String = row.get(3);
    let started_at: i64 = row.get(4);
    let heartbeat_at: i64 = row.get(5);
    let wk: Vec<u8> = row.get(6);
    let sm: Vec<u8> = row.get(7);
    if inst_id != expected_id {
        return Err(StoreError::Corrupt(format!(
            "deployment marker id `{inst_id}` did not match expected `{expected_id}`"
        )));
    }
    let (_dk, mirror) = open_state_mirror::<DeploymentInstanceMirror>(
        ctx,
        ep,
        DEPLOYMENT_TABLE,
        &inst_id,
        &wk,
        &sm,
    )?;
    mirror.verify(&inst_id, &ver, &dig, started_at, heartbeat_at)?;
    if ver != expected_version {
        return Err(StoreError::Corrupt(format!(
            "deployment marker `{inst_id}` has unexpected binary_version `{ver}` (expected `{expected_version}`)"
        )));
    }
    if let Some(expected) = expected_digest
        && dig != expected
    {
        return Err(StoreError::Corrupt(format!(
            "deployment marker `{inst_id}` has unexpected config_digest `{dig}` (expected `{expected}`)"
        )));
    }
    Ok(mirror)
}

/// Inspect `move_id` ownership across `@state` and the bound keyring on an authority-verified
/// dedicated connection (Astra #2), failing closed on any authority mismatch or error.
pub(crate) fn inspect_state_move_ownership_impl(
    ctx: &PgStateContext,
    move_id: &str,
) -> Result<StateMoveOwnership, StoreError> {
    umbel_store::blocking::check()?;
    if move_id.is_empty() {
        return Err(StoreError::invalid("move_id must not be empty"));
    }
    let pinned = super::authority::AuthorityPinnedConn::connect_and_verify(ctx)?;
    let (res_id, rcpt_id) = (format!("move:{move_id}"), format!("move-receipt:{move_id}"));
    let s = ctx.schema().as_str().to_owned();
    let (pinned_bg, ctx_bg) = (pinned.clone(), ctx.clone());
    let (state_reserved_by_us, receipt_exists_for_us) =
        pinned.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            // READ COMMITTED: avoid pinning snapshot before `{s}:deployment-instances` (#4101).
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let (dk1, dk2) = advisory_lock_key(
                AdvisoryNamespace::StateOp,
                &format!("{s}:deployment-instances"),
            );
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&dk1, &dk2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let _ = pinned_bg.reverify_exact_proof_on_tx(&tx).await?;
            let sql = format!(
                "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                        heartbeat_at, wrapped_key, sealed_mirror \
                 FROM {s}.{DEPLOYMENT_TABLE} WHERE instance_id OPERATOR(pg_catalog.=) $1"
            );
            let res_row = tx
                .query_opt(&sql, &[&res_id])
                .await
                .map_err(|e| map_pg_error(&e))?;
            if let Some(ref r) = res_row {
                let m = verify_deployment_marker_row(&ctx_bg, r, &res_id, "0.0.0-move", None)?;
                let _ = super::rotation_reconcile::parse_move_reservation_token(&res_id, &m)?;
            }
            let rcpt_row = tx
                .query_opt(&sql, &[&rcpt_id])
                .await
                .map_err(|e| map_pg_error(&e))?;
            if let Some(ref r) = rcpt_row {
                verify_deployment_marker_row(&ctx_bg, r, &rcpt_id, "state-move-receipt", None)?;
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok::<_, StoreError>((res_row.is_some(), rcpt_row.is_some()))
        })?;
    let (active_kr, keyring_has_host_keys) =
        ctx.keyring_call(|| ctx.keyring().inspect_move_status_bound(pinned.proof()))?;
    let (sealed_id, cleaning_id) = (format!("sealed:{move_id}"), format!("cleaning:{move_id}"));
    let keyring_sealed_for_us = active_kr.as_deref() == Some(sealed_id.as_str())
        || active_kr.as_deref() == Some(cleaning_id.as_str());
    let keyring_reserved_by_us = active_kr.as_deref() == Some(move_id) || keyring_sealed_for_us;
    Ok(StateMoveOwnership {
        state_reserved_by_us,
        keyring_reserved_by_us,
        keyring_sealed_for_us,
        receipt_exists_for_us,
        keyring_has_host_keys,
    })
}

pub(crate) fn abort_state_move_reservation_impl(
    ctx: &PgStateContext,
    move_id: &str,
    keyring_admin: Option<Arc<PgAdminConnection>>,
) -> Result<StateMoveAbortReport, StoreError> {
    umbel_store::blocking::check()?;
    if move_id.is_empty() {
        return Err(StoreError::invalid("move_id must not be empty"));
    }
    let _op_lease = super::rotation_reconcile::StateMoveOpLease::acquire(ctx)?;
    let pinned = super::authority::AuthorityPinnedConn::connect_and_advance(ctx)?;
    let reservation_id = format!("move:{move_id}");
    let receipt_id = format!("move-receipt:{move_id}");
    let move_id_owned = move_id.to_owned();
    let pinned_bg = pinned.clone();
    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();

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
        let authority = pinned_bg.reverify_exact_proof_on_tx(&tx).await?;

        let (sk1, sk2) = startup_key_load_lock_key(&s);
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
                    "a shared host is currently loading host keys during startup; \
                     stop all shared hosts before running `store-move-abort --state`"
                        .to_owned(),
                ),
            });
        }

        let _head = lock_state_head(&tx, ctx_bg.schema()).await?;
        let select_for_update = format!(
            "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                    heartbeat_at, wrapped_key, sealed_mirror \
             FROM {s}.{DEPLOYMENT_TABLE} \
             WHERE instance_id OPERATOR(pg_catalog.=) $1 FOR UPDATE"
        );
        if let Some(rcpt_row) = tx
            .query_opt(&select_for_update, &[&receipt_id])
            .await
            .map_err(|e| map_pg_error(&e))?
        {
            verify_deployment_marker_row(
                &ctx_bg,
                &rcpt_row,
                &receipt_id,
                "state-move-receipt",
                None,
            )?;
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "@state already holds verified move-receipt `{receipt_id}`; cannot abort after cutover verification — re-run `store-move --state` to finish cleanup"
                )),
            });
        }

        let res_row = tx
            .query_opt(&select_for_update, &[&reservation_id])
            .await
            .map_err(|e| map_pg_error(&e))?;
        let state_move_tokens = if let Some(ref r) = res_row {
            let res_mirror =
                verify_deployment_marker_row(&ctx_bg, r, &reservation_id, "0.0.0-move", None)?;
            Some(super::rotation_reconcile::parse_move_reservation_tokens(
                &reservation_id,
                &res_mirror,
            )?)
        } else {
            None
        };
        let state_reserved_by_us = state_move_tokens.is_some();

        let active_kr = ctx_bg.keyring_call(|| ctx_bg.keyring().active_host_key_move())?;
        let sealed_move_id = format!("sealed:{move_id_owned}");
        let cleaning_move_id = format!("cleaning:{move_id_owned}");
        let keyring_is_sealed = active_kr.as_deref() == Some(sealed_move_id.as_str())
            || active_kr.as_deref() == Some(cleaning_move_id.as_str());
        if keyring_is_sealed {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring reservation `{}` is sealed/cleaning for cutover; refusing to delete sealed host keys — re-run `store-move --state` to complete cutover",
                    active_kr.as_deref().unwrap_or(&sealed_move_id)
                )),
            });
        }
        let keyring_reserved_by_us = active_kr.as_deref() == Some(move_id_owned.as_str());

        if !state_reserved_by_us && !keyring_reserved_by_us {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            return Ok(StateMoveAbortReport {
                cleared_target: false,
                cleared_keyring: false,
                removed_host_keys: 0,
            });
        }
        if let Some(other) = active_kr.as_deref()
            && other != move_id_owned
            && other != sealed_move_id
            && other != cleaning_move_id
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is reserved by another store-move --state `{other}`, not `{move_id_owned}`"
                )),
            });
        }

        let mut cleared_target = false;
        if state_reserved_by_us {
            for table in STATE_MOVE_DATA_TABLES {
                tx.execute(&format!("DELETE FROM {s}.{table}"), &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;
            }
            let db_now = query_clock_ms_tx(&tx).await?;
            tx.execute(
                &format!(
                    "UPDATE {s}.head SET journal_seq = 0, updated_at = $1 \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[&db_now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            cleared_target = true;
        }

        let mut cleared_keyring = false;
        let mut removed_host_keys = 0_u64;
        if keyring_reserved_by_us {
            if let Some(admin) = keyring_admin.as_deref() {
                let Some(expected_keyring) =
                    ctx_bg.keyring_call(|| ctx_bg.keyring().pg_naming_key_fingerprint())?
                else {
                    return Err(StoreError::invalid(
                        "cannot run admin keyring abort without a verified PostgreSQL keyring identity",
                    ));
                };
                removed_host_keys = ctx_bg.keyring_call(|| {
                    abort_host_key_move_admin_bound(
                        admin,
                        &move_id_owned,
                        &expected_keyring,
                        &authority,
                    )
                })?;
            } else if let Some((ref active_tok, ref pending_tok)) = state_move_tokens {
                let released = ctx_bg.keyring_call(|| {
                    ctx_bg.keyring().release_host_key_move_if_empty_bound(
                        &move_id_owned,
                        active_tok,
                        pending_tok.as_deref(),
                        &authority,
                    )
                })?;
                if !released {
                    return Err(StoreError::Invalid(
                        "partial host:* keys exist in the PostgreSQL keyring; configure `[keyring] admin_user`, then re-run `store-move-abort --state`"
                            .to_owned(),
                    ));
                }
            } else {
                return Err(StoreError::Invalid(
                    "keyring holds an open state-move reservation without a matching @state reservation; configure `[keyring] admin_user`, then re-run `store-move-abort --state`"
                        .to_owned(),
                ));
            }
            cleared_keyring = true;
        }

        if state_reserved_by_us {
            tx.execute(
                &format!(
                    "DELETE FROM {s}.{DEPLOYMENT_TABLE} \
                     WHERE instance_id OPERATOR(pg_catalog.=) $1"
                ),
                &[&reservation_id],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(StateMoveAbortReport {
            cleared_target,
            cleared_keyring,
            removed_host_keys,
        })
    })
}

pub(crate) fn startup_key_load_lock_key(schema: &str) -> (i32, i32) {
    advisory_lock_key(
        AdvisoryNamespace::StateOp,
        &format!("{schema}:startup-key-load"),
    )
}

pub(super) fn decode_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let nibble = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    };
    let mut out = Vec::with_capacity(s.len() / 2);
    for pair in s.as_bytes().as_chunks::<2>().0 {
        let hi = nibble(pair[0])?;
        let lo = nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}
