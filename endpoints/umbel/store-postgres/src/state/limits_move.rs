//! State-move import and snapshot helpers for [`super::limits::PgLimitStore`] (`store-move
//! --state`, phase 6 specification, section 6.4).

use umbel_store::StoreError;
use umbel_store::state::StateResult;

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, PaddingBucket, encode_hex};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

use super::limits::{BYTES_TABLE, HITS_TABLE, PgLimitStore, STORE};
use super::mirrors::{LimitByteMirror, LimitHitMirror};
use super::{
    map_store_to_state, open_state_identifier, open_state_mirror, seal_state_row, share_state_head,
    state_key_candidates,
};

impl PgLimitStore {
    /// Import one hit sample (`store-move --state`, section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn import_hit(&self, key: &str, at_ms: i64, expires_ms: i64) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let key_owned = key.to_owned();
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let (cur_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
            let (cur_lookup, _) = state_key_candidates(
                &cur_lk,
                None,
                LookupDomain::LimitKey,
                key_owned.as_bytes(),
            );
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
        });
        if res.is_ok() {
            self.caches.clear_hits();
        }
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
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let key_owned = key.to_owned();
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let (cur_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
            let (cur_lookup, _) = state_key_candidates(
                &cur_lk,
                None,
                LookupDomain::LimitKey,
                key_owned.as_bytes(),
            );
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
        });
        if res.is_ok() {
            self.caches.clear_bytes();
        }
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
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_for_replace_tx(&tx, &ctx_bg).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let (cur_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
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
        });
        if res.is_ok() {
            self.caches.clear_hits();
            self.caches.clear_bytes();
        }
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
