//! What `umbel_meta.epochs` says about one schema's retired and destroyed epochs, shared by the
//! space and `@state` rotation paths.

use std::collections::{HashMap, HashSet};

use umbel_store::StoreError;

use crate::error::map_pg_error;
use crate::keyring::EpochEntryMeta;
use crate::rotation::RotationLease;
use crate::tx::{TxAccess, begin_read_tx};

/// The schema's `retired` epochs with their `retired_at`, and the epochs it marks `destroyed`.
pub(crate) type MetaRetiredAndDestroyed = (HashMap<u64, Option<i64>>, HashSet<u64>);

pub(crate) fn meta_retired_and_destroyed(
    lease: &RotationLease,
    schema: &str,
    repeatable_read: bool,
) -> Result<MetaRetiredAndDestroyed, StoreError> {
    let schema = schema.to_owned();
    lease.conn().with_client(move |client_mutex| async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_read_tx(&mut client, &TxAccess::Rotation, repeatable_read).await?;
        let rows = tx
            .query(
                "SELECT epoch, state, retired_at FROM umbel_meta.epochs \
                 WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                   AND state IN ('retired', 'destroyed')",
                &[&schema],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        let mut retired = HashMap::with_capacity(rows.len());
        let mut destroyed = HashSet::new();
        for r in rows {
            let ep_i64: i64 = r.get(0);
            let ep = u64::try_from(ep_i64).map_err(|_| {
                StoreError::Corrupt(format!("negative epoch {ep_i64} in umbel_meta.epochs"))
            })?;
            let st: String = r.get(1);
            if st == "destroyed" {
                destroyed.insert(ep);
            } else {
                retired.insert(ep, r.get::<_, Option<i64>>(2));
            }
        }
        Ok((retired, destroyed))
    })
}

/// Whether a confirmed `destroyBefore` run leaves alive a key it was asked to destroy: an epoch
/// it verified due before rotating (`asked`), or one the content side already counts destroyed
/// whose replay waits out the recovery window (#3939). `store-rekey` then must not report the
/// destruction complete. Decided by epoch, never by comparing timestamps.
pub(crate) fn explicit_destroy_left_keys(
    lease: &RotationLease,
    schema: &str,
    repeatable_read: bool,
    asked: &HashSet<u64>,
    kept: &[EpochEntryMeta],
) -> Result<bool, StoreError> {
    if kept.iter().any(|e| asked.contains(&e.epoch)) {
        return Ok(true);
    }
    if kept.is_empty() {
        return Ok(false);
    }
    let (_, destroyed) = meta_retired_and_destroyed(lease, schema, repeatable_read)?;
    Ok(kept.iter().any(|e| destroyed.contains(&e.epoch)))
}
