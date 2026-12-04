//! Destroying a retired keyring root key once nothing references it (`store-root-rotate`,
//! phase 6 section 4.7).

use std::sync::Arc;

use umbel_store::StoreError;

use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::pg_migrate::ROOT_KEY_PREFIX;
use crate::keyring::postgres::PostgresKeyring;
use crate::keyservice::{Destroyed, KeyHandle};
use crate::tx::{AdvisoryNamespace, TxAccess, advisory_lock_key, begin_read_tx};

impl PostgresKeyring {
    /// Destroy the retired root key `handle` in the key service once nothing references it
    /// (`#3938`). Under the keyring root advisory lock, which every root rotation and long-lived
    /// key write takes exclusively and which this holds across `KeyService::destroy`, it checks
    /// that `handle` is still scheduled in `umbel_keyring.pending_key_destructions`, is not the
    /// active root in `umbel_keyring.state`, and wraps no row of `umbel_keyring.long_lived_keys`.
    /// No rotation or long-lived key write can commit a new reference between the check and the
    /// destruction.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] when `handle` is not a root handle, is not scheduled for
    /// destruction, or is still referenced; the key service's error when the destruction fails.
    pub(super) fn destroy_root_if_unreferenced(
        &self,
        handle: &KeyHandle,
    ) -> Result<Destroyed, StoreError> {
        let pool = self.pool().inner().clone();
        let ks = Arc::clone(self.key_service());
        let handle = handle.clone();
        let h_str = handle.as_str().to_owned();
        self.pool().runtime().block_on(async move {
            if !h_str.starts_with(ROOT_KEY_PREFIX) {
                return Err(StoreError::Corrupt(format!(
                    "refusing to destroy non-root handle `{h_str}`"
                )));
            }
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            // The transaction sits idle while the key service destroys the key. The pool's
            // session `idle_in_transaction_session_timeout` (30 s by default), or a server, role
            // or database one, would end it there and release the lock early. (PostgreSQL 17's
            // `transaction_timeout` is not covered.)
            tx.batch_execute("SET LOCAL idle_in_transaction_session_timeout = 0")
                .await
                .map_err(|e| map_pg_error(&e))?;
            let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel_keyring:root");
            tx.query_one(
                "SELECT pg_catalog.pg_advisory_xact_lock_shared($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let row = tx
                .query_one(
                    "SELECT \
                         EXISTS (SELECT 1 FROM umbel_keyring.pending_key_destructions \
                                 WHERE key_handle OPERATOR(pg_catalog.=) $1), \
                         EXISTS (SELECT 1 FROM umbel_keyring.state \
                                 WHERE root_key_handle OPERATOR(pg_catalog.=) $1), \
                         EXISTS (SELECT 1 FROM umbel_keyring.long_lived_keys \
                                 WHERE root_key_handle OPERATOR(pg_catalog.=) $1)",
                    &[&h_str],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let (scheduled, active, wraps_long_lived): (bool, bool, bool) =
                (row.get(0), row.get(1), row.get(2));
            if !scheduled {
                return Err(StoreError::Corrupt(format!(
                    "refusing to destroy root key handle `{h_str}`: it is not scheduled in pending_key_destructions"
                )));
            }
            if active || wraps_long_lived {
                return Err(StoreError::Corrupt(format!(
                    "refusing to destroy active or referenced root key handle `{h_str}`"
                )));
            }
            // Destroy while the shared root lock is held, then release it. The transaction only
            // read, so a failed commit cannot undo anything: a destruction that happened is
            // reported as it is (`destroy` is idempotent, so a retry finds it done).
            let destroyed = ks.destroy(&handle).map_err(|e| e.to_store_error());
            let _ = tx.commit().await;
            destroyed
        })
    }
}
