//! PostgreSQL sealed [`CursorStore`] (phase 6 specification, sections 3.1 and 5.3).

use umbel_store::StoreError;
use umbel_store::state::{CursorRecord, CursorStore, StateError, StateResult, StoredCursor};

use crate::error::{map_pg_error, map_pool_error};
use crate::keyservice::now_ms;
use crate::mirrors::composite_row_pk;
use crate::seal::{LookupDomain, PaddingBucket, encode_hex, lookup_value};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

use super::mirrors::CursorMirror;
use super::{
    PgStateContext, map_store_to_state, open_state_mirror, open_state_value, read_state_head,
    seal_state_row, share_state_head, validate_space_id,
};

const STORE: &str = "cursors";
const TABLE: &str = "cursors";
const KEY_CHARS: usize = 64;

/// PostgreSQL-backed per-space, per-principal, per-consumer event cursor store.
#[derive(Debug, Clone)]
pub struct PgCursorStore {
    ctx: PgStateContext,
}

impl PgCursorStore {
    /// Construct a [`PgCursorStore`] over `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self { ctx }
    }

    /// Read back and decrypt ALL stored cursors sorted by `(space, key)` (for complete
    /// destination-set verification during `store-move --state`).
    ///
    /// # Errors
    /// [`StateError`] on database, keyring, or mirror failure.
    pub fn snapshot_all(&self) -> StateResult<Vec<(String, String, CursorRecord)>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<Vec<(String, String, CursorRecord)>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT space_lookup, key_lookup, epoch, updated_at, wrapped_key, \
                                    sealed_mirror, sealed_record \
                             FROM {s}.{TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut out = Vec::with_capacity(rows.len());
                for r in rows {
                    let r_sl: Vec<u8> = r.get(0);
                    let r_kl: Vec<u8> = r.get(1);
                    let r_ep = u64::try_from(r.get::<_, i64>(2))
                        .map_err(|_| StoreError::Corrupt("negative cursor epoch".to_owned()))?;
                    let r_upd: i64 = r.get(3);
                    let r_wk: Vec<u8> = r.get(4);
                    let r_sm: Vec<u8> = r.get(5);
                    let r_sr: Vec<u8> = r.get(6);
                    let row_pk = composite_row_pk(&[&r_sl, &r_kl]);
                    let (dk, mirror) = open_state_mirror::<CursorMirror>(
                        &ctx_bg, r_ep, TABLE, &row_pk, &r_wk, &r_sm,
                    )?;
                    mirror.verify(&r_sl, &r_kl, r_upd)?;
                    let row_id = format!("{}:{}", mirror.space, mirror.key);
                    let raw = open_state_value(&dk, TABLE, &row_id, "sealed_record", &r_sr)?;
                    let record: CursorRecord = serde_json::from_slice(&raw).map_err(|e| {
                        StoreError::Corrupt(format!("malformed cursor record: {e}"))
                    })?;
                    out.push((mirror.space, mirror.key, record));
                }
                out.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(out)
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }
}

fn valid_key(key: &str) -> StateResult<()> {
    if key.len() == KEY_CHARS && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(())
    } else {
        Err(StateError::invalid(
            "a cursor key is 64 lowercase hex characters",
        ))
    }
}

impl CursorStore for PgCursorStore {
    fn read(
        &self,
        space: &str,
        key: &str,
        legacy_keys: &[String],
    ) -> StateResult<Option<StoredCursor>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        valid_key(key)?;
        for legacy in legacy_keys {
            valid_key(legacy)?;
        }

        let candidates: Vec<String> = std::iter::once(key.to_owned())
            .chain(legacy_keys.iter().cloned())
            .collect();
        let space_owned = space.to_owned();
        let inner = self.ctx.pool().inner().clone();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<Option<StoredCursor>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let head = read_state_head(&tx, ctx_bg.schema()).await?;
                let mut space_lookups = Vec::with_capacity(head.live_epochs.len());
                let mut epoch_lks = Vec::with_capacity(head.live_epochs.len());
                for &ep in &head.live_epochs {
                    let lk = ctx_bg.epoch_lookup_key(ep)?;
                    space_lookups.push(lookup_value(
                        &lk,
                        LookupDomain::Space,
                        space_owned.as_bytes(),
                    ));
                    epoch_lks.push(lk);
                }

                for candidate in &candidates {
                    let key_lookups: Vec<Vec<u8>> = epoch_lks
                        .iter()
                        .map(|lk| lookup_value(lk, LookupDomain::CursorKey, candidate.as_bytes()))
                        .collect();
                    let row = tx
                        .query_opt(
                            &format!(
                                "SELECT space_lookup, key_lookup, epoch, updated_at, wrapped_key, \
                                        sealed_mirror, sealed_record \
                                 FROM {s}.{TABLE} \
                                 WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                   AND key_lookup OPERATOR(pg_catalog.=) ANY($2) \
                                 ORDER BY epoch DESC, updated_at DESC \
                                 LIMIT 1"
                            ),
                            &[&space_lookups, &key_lookups],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    if let Some(r) = row {
                        let r_sl: Vec<u8> = r.get(0);
                        let r_kl: Vec<u8> = r.get(1);
                        let r_ep = u64::try_from(r.get::<_, i64>(2))
                            .map_err(|_| StoreError::Corrupt("negative cursor epoch".to_owned()))?;
                        let r_upd: i64 = r.get(3);
                        let r_wk: Vec<u8> = r.get(4);
                        let r_sm: Vec<u8> = r.get(5);
                        let r_sr: Vec<u8> = r.get(6);
                        let row_pk = composite_row_pk(&[&r_sl, &r_kl]);
                        let (dk, mirror) = open_state_mirror::<CursorMirror>(
                            &ctx_bg, r_ep, TABLE, &row_pk, &r_wk, &r_sm,
                        )?;
                        mirror.verify(&r_sl, &r_kl, r_upd)?;
                        if mirror.space != space_owned || mirror.key != *candidate {
                            return Err(StoreError::Corrupt(
                                "cursor row mirror identity mismatch".to_owned(),
                            ));
                        }
                        let row_id = format!("{space_owned}:{candidate}");
                        let raw = open_state_value(&dk, TABLE, &row_id, "sealed_record", &r_sr)?;
                        let record: CursorRecord = serde_json::from_slice(&raw).map_err(|e| {
                            StoreError::Corrupt(format!("malformed cursor record: {e}"))
                        })?;
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(Some(StoredCursor {
                            key: candidate.clone(),
                            record,
                        }));
                    }
                }

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(None)
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn write(&self, space: &str, key: &str, record: &CursorRecord) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        validate_space_id(space)?;
        valid_key(key)?;
        let payload = serde_json::to_vec(record).map_err(|e| StateError::Failed {
            store: STORE,
            message: format!("serialize cursor record: {e}"),
        })?;
        let space_owned = space.to_owned();
        let key_owned = key.to_owned();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let ek = ctx_bg.epoch_key(epoch)?;
            let cur_lk = ctx_bg.epoch_lookup_key(epoch)?;

            // Remove any older-epoch copy for this logical (space, key) so mid-rotation writes
            // never leave duplicate rows across epochs.
            let mut old_spaces = Vec::new();
            let mut old_keys = Vec::new();
            for &ep in &head.live_epochs {
                if ep != epoch {
                    let lk = ctx_bg.epoch_lookup_key(ep)?;
                    old_spaces.push(lookup_value(&lk, LookupDomain::Space, space_owned.as_bytes()));
                    old_keys.push(lookup_value(&lk, LookupDomain::CursorKey, key_owned.as_bytes()));
                }
            }
            if !old_spaces.is_empty() {
                tx.execute(
                    &format!(
                        "DELETE FROM {s}.{TABLE} \
                         WHERE space_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND key_lookup OPERATOR(pg_catalog.=) ANY($2)"
                    ),
                    &[&old_spaces, &old_keys],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }

            let space_lookup = lookup_value(&cur_lk, LookupDomain::Space, space_owned.as_bytes());
            let key_lookup = lookup_value(&cur_lk, LookupDomain::CursorKey, key_owned.as_bytes());
            let updated_at = now_ms();
            let row_pk = composite_row_pk(&[&space_lookup, &key_lookup]);
            let row_id = format!("{space_owned}:{key_owned}");
            let mirror = CursorMirror {
                space: space_owned,
                key: key_owned,
                space_lookup: encode_hex(&space_lookup),
                key_lookup: encode_hex(&key_lookup),
                updated_at,
            };
            let (wrapped_key, sealed_mirror, sealed_record) = seal_state_row(
                &ek,
                epoch,
                TABLE,
                &row_pk,
                &row_id,
                "sealed_record",
                &mirror,
                &payload,
                PaddingBucket::Content,
            )?;

            tx.execute(
                &format!(
                    "INSERT INTO {s}.{TABLE} \
                     (space_lookup, key_lookup, epoch, updated_at, wrapped_key, sealed_mirror, sealed_record) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7) \
                     ON CONFLICT (space_lookup, key_lookup) DO UPDATE SET \
                         epoch = EXCLUDED.epoch, \
                         updated_at = EXCLUDED.updated_at, \
                         wrapped_key = EXCLUDED.wrapped_key, \
                         sealed_mirror = EXCLUDED.sealed_mirror, \
                         sealed_record = EXCLUDED.sealed_record"
                ),
                &[
                    &space_lookup,
                    &key_lookup,
                    &epoch_i64,
                    &updated_at,
                    &wrapped_key,
                    &sealed_mirror,
                    &sealed_record,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }
}
