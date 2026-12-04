//! PostgreSQL sealed sliding-window [`LimitStore`] (phase 6 specification, sections 3.1, 5.3
//! and 5.4).

use std::collections::BTreeSet;

use umbel_store::StoreError;
use umbel_store::state::{Admission, LimitStore, StateResult};

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, PaddingBucket, encode_hex};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

use super::mirrors::{LimitByteMirror, LimitHitMirror};
use super::{
    PgStateContext, effective_now_tx, map_store_to_state, open_state_identifier, open_state_mirror,
    seal_state_row, share_state_head, state_key_candidates,
};

const STORE: &str = "limits";
const HITS_TABLE: &str = "limit_hits";
const BYTES_TABLE: &str = "limit_bytes";
const PURGE_BATCH: i64 = 64;

/// PostgreSQL-backed sliding-window request and read-byte limit store.
#[derive(Debug, Clone)]
pub struct PgLimitStore {
    ctx: PgStateContext,
}

impl PgLimitStore {
    /// Construct a [`PgLimitStore`] over `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self { ctx }
    }

    fn decide(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Result<Vec<Admission>, StoreError> {
        if hits.is_empty() {
            return Ok(Vec::new());
        }
        let raw_hits: Vec<(String, i64)> =
            hits.iter().map(|(k, ts)| ((*k).to_owned(), *ts)).collect();
        // Lock on rotation-stable logical counter keys so concurrent instances spanning a
        // `state_lookup` rotation serialize on the exact same advisory locks, then load a fresh
        // consistent `(state_lookup, state_lookup_prev)` pair inside the transaction.
        let lock_keys: BTreeSet<String> = raw_hits.iter().map(|(k, _)| k.clone()).collect();

        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

        self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let ek = ctx_bg.epoch_key(epoch)?;

            for raw_key in &lock_keys {
                let (k1, k2) = ctx_bg.secret_advisory_lock_key("limit-key", raw_key)?;
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }

            let (cur_lk, prev_lk) = ctx_bg.state_lookup_keys_consistent()?;
            let mut decided = Vec::with_capacity(raw_hits.len());
            let mut counted_writes: i64 = 0;
            let mut newest = i64::MIN;
            let qualified_hits = format!("{s}.{HITS_TABLE}");

            for (key_str, caller_now_ms) in &raw_hits {
                let (cur_lookup, candidates) = state_key_candidates(
                    &cur_lk,
                    prev_lk.as_ref(),
                    LookupDomain::LimitKey,
                    key_str.as_bytes(),
                );
                let eff_now = effective_now_tx(&tx, ctx_bg.clock_mode(), *caller_now_ms).await?;
                let since = eff_now.saturating_sub(window_ms);
                // Fetch ALL retained rows for this key and authenticate EVERY mirror BEFORE
                // applying the `at_ms > since` window cutoff so tampering plaintext `at_ms` below
                // `since` can never exclude a live hit from verification and turn a refusal into
                // `Allowed`.
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
                             FROM {s}.{HITS_TABLE} \
                             WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             ORDER BY at_ms ASC"
                        ),
                        &[&candidates],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                let mut timestamps = Vec::with_capacity(rows.len());
                for r in rows {
                    let row_id: i64 = r.get(0);
                    let r_kl: Vec<u8> = r.get(1);
                    let r_ep = u64::try_from(r.get::<_, i64>(2))
                        .map_err(|_| StoreError::Corrupt("negative limit_hits epoch".to_owned()))?;
                    let r_at: i64 = r.get(3);
                    let r_exp: i64 = r.get(4);
                    let r_wk: Vec<u8> = r.get(5);
                    let r_sm: Vec<u8> = r.get(6);
                    let row_pk = row_id.to_string();
                    let (_, mirror) = open_state_mirror::<LimitHitMirror>(
                        &ctx_bg,
                        r_ep,
                        HITS_TABLE,
                        &row_pk,
                        &r_wk,
                        &r_sm,
                    )?;
                    mirror.verify(row_id, &r_kl, r_at, r_exp)?;
                    if r_at > since {
                        timestamps.push(r_at);
                    }
                }

                let counted = i64::try_from(timestamps.len()).unwrap_or(i64::MAX);
                if counted >= limit_i64 {
                    let offset = usize::try_from(counted - limit_i64).unwrap_or(0);
                    let holding = timestamps.get(offset).copied().unwrap_or(eff_now);
                    let leaves = holding.saturating_add(window_ms);
                    decided.push(Admission::Refused {
                        retry_after_ms: leaves.saturating_sub(eff_now).max(1),
                    });
                } else {
                    let exp = eff_now.saturating_add(window_ms);
                    let row_id: i64 = tx
                        .query_one(
                            "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                            &[&qualified_hits],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    let row_pk = row_id.to_string();
                    let mirror = LimitHitMirror {
                        id: row_id,
                        key_lookup: encode_hex(&cur_lookup),
                        at_ms: eff_now,
                        expires_ms: exp,
                    };
                    let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                        &ek,
                        epoch,
                        HITS_TABLE,
                        &row_pk,
                        &row_pk,
                        "sealed_key",
                        &mirror,
                        key_str.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.{HITS_TABLE} \
                             (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                             OVERRIDING SYSTEM VALUE \
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                        ),
                        &[
                            &row_id,
                            &cur_lookup,
                            &epoch_i64,
                            &eff_now,
                            &exp,
                            &wrapped_key,
                            &sealed_mirror,
                            &sealed_key,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    counted_writes = counted_writes.saturating_add(1);
                    newest = newest.max(eff_now);
                    decided.push(Admission::Allowed);
                }
            }

            if counted_writes > 0 {
                let purge_limit = PURGE_BATCH.saturating_mul(counted_writes);
                let purge_rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
                             FROM {s}.{HITS_TABLE} \
                             WHERE expires_ms OPERATOR(pg_catalog.<=) $1 \
                             ORDER BY expires_ms ASC, id ASC \
                             LIMIT $2 \
                             FOR UPDATE SKIP LOCKED"
                        ),
                        &[&newest, &purge_limit],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if !purge_rows.is_empty() {
                    let mut verified_ids: Vec<i64> = Vec::with_capacity(purge_rows.len());
                    for row in purge_rows {
                        let r_id: i64 = row.get(0);
                        let r_lk: Vec<u8> = row.get(1);
                        let r_epoch = u64::try_from(row.get::<_, i64>(2))
                            .map_err(|_| StoreError::Corrupt("negative limit_hits epoch".to_owned()))?;
                        let r_at: i64 = row.get(3);
                        let r_exp: i64 = row.get(4);
                        let r_wk: Vec<u8> = row.get(5);
                        let r_sm: Vec<u8> = row.get(6);
                        let (_, mirror) = open_state_mirror::<LimitHitMirror>(
                            &ctx_bg,
                            r_epoch,
                            HITS_TABLE,
                            &r_id.to_string(),
                            &r_wk,
                            &r_sm,
                        )?;
                        mirror.verify(r_id, &r_lk, r_at, r_exp)?;
                        verified_ids.push(r_id);
                    }
                    tx.execute(
                        &format!(
                            "DELETE FROM {s}.{HITS_TABLE} \
                             WHERE id OPERATOR(pg_catalog.=) ANY($1)"
                        ),
                        &[&verified_ids],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }
            }

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(decided)
        })
    }

    /// Import one hit sample (`store-move --state`, section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn import_hit(&self, key: &str, at_ms: i64, expires_ms: i64) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let res: Result<(), StoreError> = (|| {
            let (cur_lk, _) = self.ctx.state_lookup_keys()?;
            let (cur_lookup, _) =
                state_key_candidates(&cur_lk, None, LookupDomain::LimitKey, key.as_bytes());
            let s = self.ctx.schema().as_str().to_owned();
            let ctx_bg = self.ctx.clone();
            let key_owned = key.to_owned();
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                super::assert_active_move_tx(&tx, &ctx_bg).await?;
                let epoch = head.current_epoch;
                let epoch_i64 = i64::try_from(epoch)
                    .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                let ek = ctx_bg.epoch_key(epoch)?;
                super::run_with_move_authority_fence(tx, &ctx_bg, |tx| async move {
                    let qualified_hits = format!("{s}.{HITS_TABLE}");
                    let row_id: i64 = tx
                        .query_one(
                            "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                            &[&qualified_hits],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    let row_pk = row_id.to_string();
                    let mirror = LimitHitMirror {
                        id: row_id,
                        key_lookup: encode_hex(&cur_lookup),
                        at_ms,
                        expires_ms,
                    };
                    let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                        &ek,
                        epoch,
                        HITS_TABLE,
                        &row_pk,
                        &row_pk,
                        "sealed_key",
                        &mirror,
                        key_owned.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.{HITS_TABLE} \
                             (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                             OVERRIDING SYSTEM VALUE \
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                        ),
                        &[
                            &row_id,
                            &cur_lookup,
                            &epoch_i64,
                            &at_ms,
                            &expires_ms,
                            &wrapped_key,
                            &sealed_mirror,
                            &sealed_key,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    Ok((tx, ()))
                })
                .await
            })
        })();
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import one byte sample (`store-move --state`, section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn import_bytes(
        &self,
        key: &str,
        at_ms: i64,
        amount: i64,
        expires_ms: i64,
    ) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let res: Result<(), StoreError> = (|| {
            let (cur_lk, _) = self.ctx.state_lookup_keys()?;
            let (cur_lookup, _) =
                state_key_candidates(&cur_lk, None, LookupDomain::LimitKey, key.as_bytes());
            let s = self.ctx.schema().as_str().to_owned();
            let ctx_bg = self.ctx.clone();
            let key_owned = key.to_owned();
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                super::assert_active_move_tx(&tx, &ctx_bg).await?;
                let epoch = head.current_epoch;
                let epoch_i64 = i64::try_from(epoch)
                    .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                let ek = ctx_bg.epoch_key(epoch)?;
                super::run_with_move_authority_fence(tx, &ctx_bg, |tx| async move {
                    let qualified_bytes = format!("{s}.{BYTES_TABLE}");
                    let row_id: i64 = tx
                        .query_one(
                            "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                            &[&qualified_bytes],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    let row_pk = row_id.to_string();
                    let mirror = LimitByteMirror {
                        id: row_id,
                        key_lookup: encode_hex(&cur_lookup),
                        at_ms,
                        amount,
                        expires_ms,
                    };
                    let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                        &ek,
                        epoch,
                        BYTES_TABLE,
                        &row_pk,
                        &row_pk,
                        "sealed_key",
                        &mirror,
                        key_owned.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.{BYTES_TABLE} \
                             (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                             OVERRIDING SYSTEM VALUE \
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                        ),
                        &[
                            &row_id,
                            &cur_lookup,
                            &epoch_i64,
                            &at_ms,
                            &expires_ms,
                            &wrapped_key,
                            &sealed_mirror,
                            &sealed_key,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    Ok((tx, ()))
                })
                .await
            })
        })();
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Atomically replace all `limit_hits` and `limit_bytes` rows in one transaction during
    /// `store-move --state` so interrupted moves can resume without duplicating sliding-window
    /// samples (section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn replace_all_for_import(
        &self,
        hits: &[(String, i64, i64)],
        bytes: &[(String, i64, i64, i64)],
    ) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let hits_owned = hits.to_vec();
        let bytes_owned = bytes.to_vec();
        let res: Result<(), StoreError> = (|| {
            let (cur_lk, _) = self.ctx.state_lookup_keys()?;
            let s = self.ctx.schema().as_str().to_owned();
            let ctx_bg = self.ctx.clone();
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                super::assert_active_move_for_replace_tx(&tx, &ctx_bg).await?;
                let epoch = head.current_epoch;
                let epoch_i64 = i64::try_from(epoch)
                    .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                let ek = ctx_bg.epoch_key(epoch)?;
                super::run_with_move_authority_fence(tx, &ctx_bg, |tx| async move {
                    tx.execute(&format!("DELETE FROM {s}.{HITS_TABLE}"), &[])
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    tx.execute(&format!("DELETE FROM {s}.{BYTES_TABLE}"), &[])
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let qualified_hits = format!("{s}.{HITS_TABLE}");
                    for (key, at_ms, expires_ms) in &hits_owned {
                        let (cur_lookup, _) = state_key_candidates(
                            &cur_lk,
                            None,
                            LookupDomain::LimitKey,
                            key.as_bytes(),
                        );
                        let row_id: i64 = tx
                            .query_one(
                                "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                                &[&qualified_hits],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .get(0);
                        let row_pk = row_id.to_string();
                        let mirror = LimitHitMirror {
                            id: row_id,
                            key_lookup: encode_hex(&cur_lookup),
                            at_ms: *at_ms,
                            expires_ms: *expires_ms,
                        };
                        let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                            &ek,
                            epoch,
                            HITS_TABLE,
                            &row_pk,
                            &row_pk,
                            "sealed_key",
                            &mirror,
                            key.as_bytes(),
                            PaddingBucket::Identifier,
                        )?;
                        tx.execute(
                            &format!(
                                "INSERT INTO {s}.{HITS_TABLE} \
                                 (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                                 OVERRIDING SYSTEM VALUE \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                            ),
                            &[
                                &row_id,
                                &cur_lookup,
                                &epoch_i64,
                                at_ms,
                                expires_ms,
                                &wrapped_key,
                                &sealed_mirror,
                                &sealed_key,
                            ],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    }

                    let qualified_bytes = format!("{s}.{BYTES_TABLE}");
                    for (key, at_ms, amount, expires_ms) in &bytes_owned {
                        let (cur_lookup, _) = state_key_candidates(
                            &cur_lk,
                            None,
                            LookupDomain::LimitKey,
                            key.as_bytes(),
                        );
                        let row_id: i64 = tx
                            .query_one(
                                "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                                &[&qualified_bytes],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .get(0);
                        let row_pk = row_id.to_string();
                        let mirror = LimitByteMirror {
                            id: row_id,
                            key_lookup: encode_hex(&cur_lookup),
                            at_ms: *at_ms,
                            amount: *amount,
                            expires_ms: *expires_ms,
                        };
                        let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                            &ek,
                            epoch,
                            BYTES_TABLE,
                            &row_pk,
                            &row_pk,
                            "sealed_key",
                            &mirror,
                            key.as_bytes(),
                            PaddingBucket::Identifier,
                        )?;
                        tx.execute(
                            &format!(
                                "INSERT INTO {s}.{BYTES_TABLE} \
                                 (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                                 OVERRIDING SYSTEM VALUE \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                            ),
                            &[
                                &row_id,
                                &cur_lookup,
                                &epoch_i64,
                                at_ms,
                                expires_ms,
                                &wrapped_key,
                                &sealed_mirror,
                                &sealed_key,
                            ],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    }

                    Ok((tx, ()))
                })
                .await
            })
        })();
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Read back and decrypt all `limit_hits` `(key, at_ms, expires_ms)` and `limit_bytes`
    /// `(key, at_ms, amount, expires_ms)` sorted deterministically for `store-move --state`
    /// count and digest verification (section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on database, keyring, or mirror integrity failure.
    #[allow(clippy::type_complexity)]
    pub fn snapshot_rows(
        &self,
    ) -> StateResult<(Vec<(String, i64, i64)>, Vec<(String, i64, i64, i64)>)> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let ctx = self.ctx.clone();
        let s = ctx.schema().as_str().to_owned();
        let res: Result<(Vec<(String, i64, i64)>, Vec<(String, i64, i64, i64)>), StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;

                let hit_rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key \
                             FROM {s}.{HITS_TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut hits = Vec::with_capacity(hit_rows.len());
                for r in hit_rows {
                    let row_id: i64 = r.get(0);
                    let kl: Vec<u8> = r.get(1);
                    let ep = u64::try_from(r.get::<_, i64>(2))
                        .map_err(|_| StoreError::Corrupt("negative limit_hits epoch".to_owned()))?;
                    let at_ms: i64 = r.get(3);
                    let expires_ms: i64 = r.get(4);
                    let wk: Vec<u8> = r.get(5);
                    let sm: Vec<u8> = r.get(6);
                    let sk: Vec<u8> = r.get(7);
                    let row_pk = row_id.to_string();
                    let (dk, mirror) = open_state_mirror::<LimitHitMirror>(
                        &ctx, ep, HITS_TABLE, &row_pk, &wk, &sm,
                    )?;
                    mirror.verify(row_id, &kl, at_ms, expires_ms)?;
                    let raw = open_state_identifier(&dk, HITS_TABLE, &row_pk, "sealed_key", &sk)?;
                    let key = String::from_utf8(raw).map_err(|_| {
                        StoreError::Corrupt("limit_hits key is not valid UTF-8".to_owned())
                    })?;
                    hits.push((key, at_ms, expires_ms));
                }

                let byte_rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key \
                             FROM {s}.{BYTES_TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut bytes = Vec::with_capacity(byte_rows.len());
                for r in byte_rows {
                    let row_id: i64 = r.get(0);
                    let kl: Vec<u8> = r.get(1);
                    let ep = u64::try_from(r.get::<_, i64>(2)).map_err(|_| {
                        StoreError::Corrupt("negative limit_bytes epoch".to_owned())
                    })?;
                    let at_ms: i64 = r.get(3);
                    let expires_ms: i64 = r.get(4);
                    let wk: Vec<u8> = r.get(5);
                    let sm: Vec<u8> = r.get(6);
                    let sk: Vec<u8> = r.get(7);
                    let row_pk = row_id.to_string();
                    let (dk, mirror) = open_state_mirror::<LimitByteMirror>(
                        &ctx,
                        ep,
                        BYTES_TABLE,
                        &row_pk,
                        &wk,
                        &sm,
                    )?;
                    mirror.verify(row_id, &kl, at_ms, expires_ms)?;
                    let raw = open_state_identifier(&dk, BYTES_TABLE, &row_pk, "sealed_key", &sk)?;
                    let key = String::from_utf8(raw).map_err(|_| {
                        StoreError::Corrupt("limit_bytes key is not valid UTF-8".to_owned())
                    })?;
                    bytes.push((key, at_ms, mirror.amount, expires_ms));
                }

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                hits.sort();
                bytes.sort();
                Ok((hits, bytes))
            });
        res.map_err(|e| map_store_to_state(STORE, e))
    }
}

impl LimitStore for PgLimitStore {
    fn hit(&self, key: &str, limit: u64, window_ms: i64, now_ms: i64) -> StateResult<Admission> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        self.decide(&[(key, now_ms)], limit, window_ms)
            .map(|decided| decided[0])
            .map_err(|e| map_store_to_state(STORE, e))
    }

    fn hit_all(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Vec<StateResult<Admission>> {
        if let Err(err) = umbel_store::blocking::check() {
            return vec![Err(map_store_to_state(STORE, err)); hits.len()];
        }
        match self.decide(hits, limit, window_ms) {
            Ok(decided) => decided.into_iter().map(Ok).collect(),
            Err(err) => {
                let mapped = map_store_to_state(STORE, err);
                vec![Err(mapped); hits.len()]
            }
        }
    }

    fn bytes_admit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> StateResult<Admission> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let res: Result<Admission, StoreError> = {
            let key_bytes = key.as_bytes().to_vec();
            let s = self.ctx.schema().as_str().to_owned();
            let ctx_bg = self.ctx.clone();
            let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                // Refresh a consistent lookup-key generation so a peer's concurrent `bytes_add`
                // under a freshly rotated `state_lookup` key is never missed by a stale cache.
                let (cur_lk, prev_lk) = ctx_bg.state_lookup_keys_consistent()?;
                let (_, candidates) = state_key_candidates(
                    &cur_lk,
                    prev_lk.as_ref(),
                    LookupDomain::LimitKey,
                    &key_bytes,
                );
                let eff_now = effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms).await?;
                let since = eff_now.saturating_sub(window_ms);
                // Fetch ALL retained rows for this key and authenticate EVERY mirror BEFORE
                // applying the `at_ms > since` window cutoff so tampering plaintext `at_ms` below
                // `since` can never omit a live byte sample and turn a refusal into `Allowed`.
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
                             FROM {s}.{BYTES_TABLE} \
                             WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             ORDER BY at_ms ASC"
                        ),
                        &[&candidates],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut entries = Vec::with_capacity(rows.len());
                for r in rows {
                    let row_id: i64 = r.get(0);
                    let r_kl: Vec<u8> = r.get(1);
                    let r_ep = u64::try_from(r.get::<_, i64>(2))
                        .map_err(|_| StoreError::Corrupt("negative limit_bytes epoch".to_owned()))?;
                    let r_at: i64 = r.get(3);
                    let r_exp: i64 = r.get(4);
                    let r_wk: Vec<u8> = r.get(5);
                    let r_sm: Vec<u8> = r.get(6);
                    let row_pk = row_id.to_string();
                    let (_, mirror) = open_state_mirror::<LimitByteMirror>(
                        &ctx_bg,
                        r_ep,
                        BYTES_TABLE,
                        &row_pk,
                        &r_wk,
                        &r_sm,
                    )?;
                    mirror.verify(row_id, &r_kl, r_at, r_exp)?;
                    if r_at > since {
                        entries.push((r_at, mirror.amount));
                    }
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;

                let mut total: i64 = entries
                    .iter()
                    .fold(0, |sum, (_, amt)| sum.saturating_add(*amt));
                if total < limit_i64 {
                    return Ok(Admission::Allowed);
                }
                let mut leaves = eff_now.saturating_add(window_ms);
                for (at, amt) in &entries {
                    total = total.saturating_sub(*amt);
                    if total < limit_i64 {
                        leaves = at.saturating_add(window_ms);
                        break;
                    }
                }
                Ok(Admission::Refused {
                    retry_after_ms: leaves.saturating_sub(eff_now).max(1),
                })
            })
        };
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn bytes_add(&self, key: &str, bytes: u64, window_ms: i64, now_ms: i64) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let res: Result<(), StoreError> = {
            let s = self.ctx.schema().as_str().to_owned();
            let ctx_bg = self.ctx.clone();
            let key_owned = key.to_owned();
            let amount_i64 = i64::try_from(bytes).unwrap_or(i64::MAX);
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                let (k1, k2) = ctx_bg.secret_advisory_lock_key("limit-bytes-key", &key_owned)?;
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                let (cur_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
                let (cur_lookup, _) = state_key_candidates(
                    &cur_lk,
                    None,
                    LookupDomain::LimitKey,
                    key_owned.as_bytes(),
                );
                let eff_now = effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms).await?;
                let exp = eff_now.saturating_add(window_ms);
                let epoch = head.current_epoch;
                let epoch_i64 = i64::try_from(epoch)
                    .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                let ek = ctx_bg.epoch_key(epoch)?;
                let qualified_bytes = format!("{s}.{BYTES_TABLE}");
                let row_id: i64 = tx
                    .query_one(
                        "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                        &[&qualified_bytes],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                let row_pk = row_id.to_string();
                let mirror = LimitByteMirror {
                    id: row_id,
                    key_lookup: encode_hex(&cur_lookup),
                    at_ms: eff_now,
                    amount: amount_i64,
                    expires_ms: exp,
                };
                let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                    &ek,
                    epoch,
                    BYTES_TABLE,
                    &row_pk,
                    &row_pk,
                    "sealed_key",
                    &mirror,
                    key_owned.as_bytes(),
                    PaddingBucket::Identifier,
                )?;
                tx.execute(
                    &format!(
                        "INSERT INTO {s}.{BYTES_TABLE} \
                         (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                         OVERRIDING SYSTEM VALUE \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                    ),
                    &[
                        &row_id,
                        &cur_lookup,
                        &epoch_i64,
                        &eff_now,
                        &exp,
                        &wrapped_key,
                        &sealed_mirror,
                        &sealed_key,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                let purge_rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
                             FROM {s}.{BYTES_TABLE} \
                             WHERE expires_ms OPERATOR(pg_catalog.<=) $1 \
                             ORDER BY expires_ms ASC, id ASC \
                             LIMIT $2 \
                             FOR UPDATE SKIP LOCKED"
                        ),
                        &[&eff_now, &PURGE_BATCH],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if !purge_rows.is_empty() {
                    let mut verified_ids: Vec<i64> = Vec::with_capacity(purge_rows.len());
                    for row in purge_rows {
                        let r_id: i64 = row.get(0);
                        let r_lk: Vec<u8> = row.get(1);
                        let r_epoch = u64::try_from(row.get::<_, i64>(2))
                            .map_err(|_| StoreError::Corrupt("negative limit_bytes epoch".to_owned()))?;
                        let r_at: i64 = row.get(3);
                        let r_exp: i64 = row.get(4);
                        let r_wk: Vec<u8> = row.get(5);
                        let r_sm: Vec<u8> = row.get(6);
                        let (_, mirror) = open_state_mirror::<LimitByteMirror>(
                            &ctx_bg,
                            r_epoch,
                            BYTES_TABLE,
                            &r_id.to_string(),
                            &r_wk,
                            &r_sm,
                        )?;
                        mirror.verify(r_id, &r_lk, r_at, r_exp)?;
                        verified_ids.push(r_id);
                    }
                    tx.execute(
                        &format!(
                            "DELETE FROM {s}.{BYTES_TABLE} \
                             WHERE id OPERATOR(pg_catalog.=) ANY($1)"
                        ),
                        &[&verified_ids],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(())
            })
        };
        res.map_err(|e| map_store_to_state(STORE, e))
    }
}
