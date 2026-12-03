//! PostgreSQL sealed [`NonceStore`] (phase 6 specification, sections 3.1, 5.3 and 5.4).

use umbel_store::StoreError;
use umbel_store::state::{MAX_KEEP_MS, MAX_KEY_BYTES, NonceStore, StateResult};

use crate::error::{map_pg_error, map_pool_error};
use crate::seal::{LookupDomain, PaddingBucket, encode_hex};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

use super::mirrors::NonceMirror;
use super::{
    PgStateContext, effective_now_tx, map_store_to_state, open_state_identifier, open_state_mirror,
    pk_hex, seal_state_row, share_state_head, state_key_candidates,
};

const STORE: &str = "nonces";
const TABLE: &str = "nonces";
const PURGE_BATCH: i64 = 64;

/// PostgreSQL-backed single-use nonce store on `@state.nonces`.
#[derive(Debug, Clone)]
pub struct PgNonceStore {
    ctx: PgStateContext,
}

impl PgNonceStore {
    /// Construct a [`PgNonceStore`] over `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self { ctx }
    }

    /// Import one spent nonce row (`store-move --state`, section 6.4) preserving its original
    /// `at_ms` and `expires_ms`. Returns `Ok(true)` if inserted, `Ok(false)` if already present.
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn import_row(&self, key: &str, at_ms: i64, expires_ms: i64) -> StateResult<bool> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if key.is_empty() || key.len() > MAX_KEY_BYTES {
            return Ok(false);
        }
        let ctx = self.ctx.clone();
        let key_owned = key.to_owned();
        let res: Result<bool, StoreError> = (|| {
            let (cur_lk, prev_lk) = ctx.state_lookup_keys()?;
            let (cur_lookup, candidates) = state_key_candidates(
                &cur_lk,
                prev_lk.as_ref(),
                LookupDomain::StateKey,
                key_owned.as_bytes(),
            );
            let s = ctx.schema().as_str().to_owned();
            let ctx_bg = ctx.clone();
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                let epoch = head.current_epoch;
                let epoch_i64 = i64::try_from(epoch)
                    .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                let ek = ctx_bg.epoch_key(epoch)?;

                if candidates.len() > 1 {
                    let prev_lookup = &candidates[1];
                    let exists: bool = tx
                        .query_one(
                            &format!(
                                "SELECT EXISTS (SELECT 1 FROM {s}.{TABLE} WHERE key_lookup OPERATOR(pg_catalog.=) $1)"
                            ),
                            &[prev_lookup],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    if exists {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(false);
                    }
                }

                let mirror = NonceMirror {
                    key_lookup: encode_hex(&cur_lookup),
                    at_ms,
                    expires_ms,
                };
                let row_pk = pk_hex(&cur_lookup);
                let (wrapped_key, sealed_mirror, sealed_payload) = seal_state_row(
                    &ek,
                    epoch,
                    TABLE,
                    &row_pk,
                    &row_pk,
                    "sealed_payload",
                    &mirror,
                    key_owned.as_bytes(),
                    PaddingBucket::Identifier,
                )?;
                // Fail-closed: `INSERT ... ON CONFLICT DO NOTHING` runs before purging expired
                // rows, so a not-yet-purged expired nonce still refuses replay (`Ok(false)`).
                let inserted = tx
                    .execute(
                        &format!(
                            "INSERT INTO {s}.{TABLE} \
                             (key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_payload) \
                             VALUES ($1, $2, $3, $4, $5, $6, $7) \
                             ON CONFLICT (key_lookup) DO NOTHING"
                        ),
                        &[
                            &cur_lookup,
                            &epoch_i64,
                            &at_ms,
                            &expires_ms,
                            &wrapped_key,
                            &sealed_mirror,
                            &sealed_payload,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(inserted == 1)
            })
        })();
        res.map_err(|e| map_store_to_state(STORE, e))
    }
    /// Read back and decrypt every spent nonce row `(key, at_ms, expires_ms)` sorted by `key` for
    /// `store-move --state` count and digest verification (section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on database, keyring, or mirror integrity failure.
    pub fn snapshot_rows(&self) -> StateResult<Vec<(String, i64, i64)>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let ctx = self.ctx.clone();
        let s = ctx.schema().as_str().to_owned();
        let res: Result<Vec<(String, i64, i64)>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_payload \
                             FROM {s}.{TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    let kl: Vec<u8> = r.get(0);
                    let ep = u64::try_from(r.get::<_, i64>(1))
                        .map_err(|_| StoreError::Corrupt("negative nonce epoch".to_owned()))?;
                    let at_ms: i64 = r.get(2);
                    let expires_ms: i64 = r.get(3);
                    let wk: Vec<u8> = r.get(4);
                    let sm: Vec<u8> = r.get(5);
                    let sp: Vec<u8> = r.get(6);
                    let row_pk = pk_hex(&kl);
                    let (dk, mirror) =
                        open_state_mirror::<NonceMirror>(&ctx, ep, TABLE, &row_pk, &wk, &sm)?;
                    mirror.verify(&kl, at_ms, expires_ms)?;
                    let raw = open_state_identifier(&dk, TABLE, &row_pk, "sealed_payload", &sp)?;
                    let key = String::from_utf8(raw).map_err(|_| {
                        StoreError::Corrupt("nonce key is not valid UTF-8".to_owned())
                    })?;
                    out.push((key, at_ms, expires_ms));
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                out.sort();
                Ok(out)
            });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Spend `key` only if `valid_until_ms` has not already passed on the authoritative PostgreSQL
    /// `clock_timestamp()` inside the spend transaction, keeping the spent row until
    /// `keep_until_ms` (Astra B3 + B4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn consume_before(
        &self,
        key: &str,
        valid_until_ms: i64,
        keep_until_ms: i64,
        now_ms: i64,
    ) -> StateResult<bool> {
        self.consume_inner(key, keep_until_ms, now_ms, Some(valid_until_ms))
    }

    /// Spend `key` only if `expires_ms` has not already passed on the authoritative PostgreSQL
    /// `clock_timestamp()` inside the spend transaction (Astra B3).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn consume_unexpired(&self, key: &str, expires_ms: i64, now_ms: i64) -> StateResult<bool> {
        self.consume_inner(key, expires_ms, now_ms, Some(expires_ms))
    }

    fn consume_inner(
        &self,
        key: &str,
        expires_ms: i64,
        now_ms: i64,
        valid_until_ms: Option<i64>,
    ) -> StateResult<bool> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if key.is_empty() || key.len() > MAX_KEY_BYTES {
            return Ok(false);
        }
        let ctx = self.ctx.clone();
        let key_owned = key.to_owned();
        let res: Result<bool, StoreError> = {
            let inner = ctx.pool().inner().clone();
            let s = ctx.schema().as_str().to_owned();
            let ctx_bg = ctx.clone();
            self.ctx.pool().runtime().block_on(async move {
                let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;

                // Serialize spends per logical nonce key under a secret-keyed, rotation-stable
                // advisory lock BEFORE sampling `clock_timestamp()`, then load
                // `(state_lookup, state_lookup_prev)` from one fresh keyring generation so
                // concurrent hosts across a lookup-key rotation never double-spend and `pg_locks`
                // never exposes unkeyed hashes of logical keys.
                let (k1, k2) = ctx_bg.secret_advisory_lock_key("nonce-key", &key_owned)?;
                tx.query_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                let eff_now = effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms).await?;
                if let Some(deadline) = valid_until_ms
                    && deadline <= eff_now
                {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(false);
                }
                // Preserve the caller's absolute expiry deadline (clamped to `[eff_now, eff_now + MAX_KEEP_MS]`)
                // so peers validating against the shared database clock agree on retention.
                let keep = expires_ms.clamp(eff_now, eff_now.saturating_add(MAX_KEEP_MS));

                let (cur_lk, prev_lk) = ctx_bg.state_lookup_keys_consistent()?;
                let (cur_lookup, candidates) = state_key_candidates(
                    &cur_lk,
                    prev_lk.as_ref(),
                    LookupDomain::StateKey,
                    key_owned.as_bytes(),
                );

                // If `state_lookup_prev` is active, check whether the nonce was already spent
                // under the previous lookup key, authenticating BOTH `sealed_mirror` and
                // `sealed_payload` (verifying logical key equality) so a damaged payload fails
                // closed with `Corrupt` instead of returning `Ok(false)`.
                if candidates.len() > 1 {
                    let prev_lookup = &candidates[1];
                    if let Some(prev_row) = tx
                        .query_opt(
                            &format!(
                                "SELECT epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                                        sealed_payload \
                                 FROM {s}.{TABLE} \
                                 WHERE key_lookup OPERATOR(pg_catalog.=) $1"
                            ),
                            &[prev_lookup],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                    {
                        verify_nonce_row(&ctx_bg, prev_lookup, &key_owned, &prev_row)?;
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(false);
                    }
                }

                let epoch = head.current_epoch;
                let epoch_i64 = i64::try_from(epoch)
                    .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
                let ek = ctx_bg.epoch_key(epoch)?;
                let row_pk = pk_hex(&cur_lookup);
                let mirror = NonceMirror {
                    key_lookup: row_pk.clone(),
                    at_ms: eff_now,
                    expires_ms: keep,
                };
                let (wrapped_key, sealed_mirror, sealed_payload) = seal_state_row(
                    &ek,
                    epoch,
                    TABLE,
                    &row_pk,
                    &row_pk,
                    "sealed_payload",
                    &mirror,
                    key_owned.as_bytes(),
                    PaddingBucket::Identifier,
                )?;

                // Fail-closed: `INSERT ... ON CONFLICT DO NOTHING` runs before purging expired
                // rows, so a not-yet-purged expired nonce still refuses replay (`Ok(false)`).
                let inserted = tx
                    .execute(
                        &format!(
                            "INSERT INTO {s}.{TABLE} \
                             (key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_payload) \
                             VALUES ($1, $2, $3, $4, $5, $6, $7) \
                             ON CONFLICT (key_lookup) DO NOTHING"
                        ),
                        &[
                            &cur_lookup,
                            &epoch_i64,
                            &eff_now,
                            &keep,
                            &wrapped_key,
                            &sealed_mirror,
                            &sealed_payload,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                // If conflict on existing row, authenticate BOTH `sealed_mirror` and
                // `sealed_payload` (verifying logical key equality) so a tampered expiry or
                // damaged payload fails closed with `Corrupt` instead of returning `Ok(false)`.
                if inserted == 0 {
                    let existing = tx
                        .query_opt(
                            &format!(
                                "SELECT epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                                        sealed_payload \
                                 FROM {s}.{TABLE} \
                                 WHERE key_lookup OPERATOR(pg_catalog.=) $1"
                            ),
                            &[&cur_lookup],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .ok_or_else(|| {
                            StoreError::Corrupt(
                                "nonce insert conflicted on key_lookup but conflicting row was absent"
                                    .to_owned(),
                            )
                        })?;
                    verify_nonce_row(&ctx_bg, &cur_lookup, &key_owned, &existing)?;
                }

                // Verify every purge candidate's authenticated mirror before deleting so tampering
                // with plaintext `expires_ms` on a live nonce cannot cause an unrelated spend to
                // erase its replay guard.
                let purge_rows = tx
                    .query(
                        &format!(
                            "SELECT key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
                             FROM {s}.{TABLE} \
                             WHERE expires_ms OPERATOR(pg_catalog.<) $1 \
                             ORDER BY expires_ms ASC \
                             LIMIT $2 \
                             FOR UPDATE SKIP LOCKED"
                        ),
                        &[&eff_now, &PURGE_BATCH],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if !purge_rows.is_empty() {
                    let mut verified_lookups: Vec<Vec<u8>> = Vec::with_capacity(purge_rows.len());
                    for row in purge_rows {
                        let p_lk: Vec<u8> = row.get(0);
                        let p_epoch = u64::try_from(row.get::<_, i64>(1))
                            .map_err(|_| StoreError::Corrupt("negative nonce epoch".to_owned()))?;
                        let p_at: i64 = row.get(2);
                        let p_exp: i64 = row.get(3);
                        let p_wk: Vec<u8> = row.get(4);
                        let p_sm: Vec<u8> = row.get(5);
                        let (_, mirror) = open_state_mirror::<NonceMirror>(
                            &ctx_bg,
                            p_epoch,
                            TABLE,
                            &pk_hex(&p_lk),
                            &p_wk,
                            &p_sm,
                        )?;
                        mirror.verify(&p_lk, p_at, p_exp)?;
                        verified_lookups.push(p_lk);
                    }
                    tx.execute(
                        &format!(
                            "DELETE FROM {s}.{TABLE} \
                             WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1)"
                        ),
                        &[&verified_lookups],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(inserted == 1)
            })
        };
        res.map_err(|e| map_store_to_state(STORE, e))
    }
}

fn verify_nonce_row(
    ctx: &PgStateContext,
    key_lookup: &[u8],
    expected_key: &str,
    row: &tokio_postgres::Row,
) -> Result<(), StoreError> {
    let epoch = u64::try_from(row.get::<_, i64>(0))
        .map_err(|_| StoreError::Corrupt("negative nonce epoch".to_owned()))?;
    let at_ms: i64 = row.get(1);
    let expires_ms: i64 = row.get(2);
    let wk: Vec<u8> = row.get(3);
    let sm: Vec<u8> = row.get(4);
    let sp: Vec<u8> = row.get(5);
    let row_pk = pk_hex(key_lookup);
    let (dk, mirror) = open_state_mirror::<NonceMirror>(ctx, epoch, TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(key_lookup, at_ms, expires_ms)?;
    let raw = open_state_identifier(&dk, TABLE, &row_pk, "sealed_payload", &sp)?;
    if raw != expected_key.as_bytes() {
        return Err(StoreError::Corrupt(
            "nonce sealed_payload does not match expected logical key".to_owned(),
        ));
    }
    Ok(())
}

impl NonceStore for PgNonceStore {
    fn consume(&self, key: &str, expires_ms: i64, now_ms: i64) -> StateResult<bool> {
        self.consume_inner(key, expires_ms, now_ms, None)
    }

    fn consume_before(
        &self,
        key: &str,
        valid_until_ms: i64,
        keep_until_ms: i64,
        now_ms: i64,
    ) -> StateResult<bool> {
        self.consume_inner(key, keep_until_ms, now_ms, Some(valid_until_ms))
    }

    fn consume_unexpired(&self, key: &str, expires_ms: i64, now_ms: i64) -> StateResult<bool> {
        self.consume_inner(key, expires_ms, now_ms, Some(expires_ms))
    }
}
