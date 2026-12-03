//! Move-access authentication and move-guarded transaction helpers for [`PgSpaceContext`].

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::space::PgSpaceContext;
use crate::tx::{HeadRow, TxAccess};

impl PgSpaceContext {
    /// Load `(ATTEST_KEY, space_lookup)` from the workspace keyring to authenticate move-bound
    /// (`mv:`) space rows inside read and snapshot transactions (`#252`, `#253`).
    pub(crate) fn load_move_auth_keys(
        &self,
    ) -> Result<(zeroize::Zeroizing<[u8; crate::seal::KEY_BYTES]>, Vec<u8>), StoreError> {
        let attest = self
            .keyring
            .load_long_lived_key(crate::keyring::ATTEST_KEY)?;
        let naming = self
            .keyring
            .load_long_lived_key(crate::keyring::NAMING_KEY)?;
        let sl = crate::moves::space_lookup_bytes(&naming, &self.space_id);
        Ok((attest, sl))
    }

    pub(crate) async fn load_move_auth_keys_async(
        &self,
    ) -> Result<(zeroize::Zeroizing<[u8; crate::seal::KEY_BYTES]>, Vec<u8>), StoreError> {
        let ctx_c = self.clone();
        tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| ctx_c.load_move_auth_keys())
        })
        .await
        .map_err(|e| StoreError::Io(format!("move auth key load failed: {e}")))?
    }

    /// Authenticate and lock (`FOR UPDATE`) the `umbel_meta.moves` row for a copying-target write
    /// transaction using preloaded `(ATTEST_KEY, space_lookup)` AFTER `<schema>.head` has already
    /// been locked (`#273`, `#277`).
    pub(crate) async fn verify_copying_move_write_locked<C: tokio_postgres::GenericClient>(
        &self,
        client: &C,
        head: &HeadRow,
        expected_move_id: &str,
        expected_store_id: &str,
        preloaded: &(zeroize::Zeroizing<[u8; crate::seal::KEY_BYTES]>, Vec<u8>),
    ) -> Result<(), StoreError> {
        if head.store_id.starts_with("mv:")
            && crate::moves::parse_move_bound_store_id(&head.store_id).is_none()
        {
            return Err(StoreError::Corrupt(format!(
                "malformed move-bound head.store_id `{}`",
                head.store_id
            )));
        }
        if head.store_id != expected_store_id
            || head.frozen_move_id.is_some()
            || head.retired_move_id.is_some()
            || crate::moves::parse_move_bound_store_id(&head.store_id) != Some(expected_move_id)
        {
            return Err(StoreError::Busy);
        }
        crate::tx::ensure_mv_store_authenticated_states_locked(
            client,
            head,
            &self.space_id,
            &self.backend_id,
            &preloaded.0,
            &preloaded.1,
            &["copying"],
            true,
        )
        .await
    }

    /// Enforce `bound_store_id`, `move_writer_guard`, `move_reader_guard`, and HMAC-SHA256
    /// `umbel_meta.moves` authentication against `head` using ONLY already-`preloaded` keys
    /// (zero keyring I/O while holding any DB lock). Returns `Ok(false)` when `head` requires
    /// move-auth keys that were not yet preloaded, signalling the caller to drop any lock,
    /// preload outside the transaction, and retry (`#260`, `#271`, `#280`).
    pub(crate) async fn verify_head_move_access_no_io<C: tokio_postgres::GenericClient>(
        &self,
        client: &C,
        head: &HeadRow,
        preloaded: Option<&(zeroize::Zeroizing<[u8; crate::seal::KEY_BYTES]>, Vec<u8>)>,
    ) -> Result<bool, StoreError> {
        if head.store_id.starts_with("mv:")
            && crate::moves::parse_move_bound_store_id(&head.store_id).is_none()
        {
            return Err(StoreError::Corrupt(format!(
                "malformed move-bound head.store_id `{}`",
                head.store_id
            )));
        }
        if let Some((guard_mid, guard_sid)) = &self.move_writer_guard {
            if head.store_id != *guard_sid {
                return Err(StoreError::Busy);
            }
            if crate::moves::parse_move_bound_store_id(&head.store_id) != Some(guard_mid.as_str()) {
                return Err(StoreError::Busy);
            }
            let Some((attest, sl)) = preloaded else {
                self.seen_mv_store
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                return Ok(false);
            };
            crate::tx::ensure_mv_store_authenticated_states(
                client,
                head,
                &self.space_id,
                &self.backend_id,
                attest,
                sl,
                &["copying"],
            )
            .await?;
            return Ok(true);
        }
        if let Some((guard_mid, guard_sid)) = &self.move_reader_guard {
            if head.store_id != *guard_sid {
                return Err(StoreError::Busy);
            }
            if crate::moves::parse_move_bound_store_id(&head.store_id) != Some(guard_mid.as_str()) {
                return Err(StoreError::Busy);
            }
            let Some((attest, sl)) = preloaded else {
                self.seen_mv_store
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                return Ok(false);
            };
            crate::tx::ensure_mv_store_authenticated_states(
                client,
                head,
                &self.space_id,
                &self.backend_id,
                attest,
                sl,
                &["copying", "verified"],
            )
            .await?;
            return Ok(true);
        }
        self.verify_bound_store_id(head)?;
        if !head.store_id.starts_with("mv:") {
            return Ok(true);
        }
        self.seen_mv_store
            .store(true, std::sync::atomic::Ordering::Relaxed);
        let Some((attest, sl)) = preloaded else {
            return Ok(false);
        };
        crate::tx::ensure_mv_store_authenticated(
            client,
            head,
            &self.space_id,
            &self.backend_id,
            attest,
            sl,
        )
        .await?;
        Ok(true)
    }

    /// Enforce `bound_store_id`, `move_writer_guard`, `move_reader_guard`, and HMAC-SHA256
    /// `umbel_meta.moves` authentication against `head` using `preloaded` `(ATTEST_KEY,
    /// space_lookup)` (falling back to async keyring load only for read-only callers that hold
    /// no write lock).
    pub(crate) async fn verify_head_move_access<C: tokio_postgres::GenericClient>(
        &self,
        client: &C,
        head: &HeadRow,
        preloaded: Option<&(zeroize::Zeroizing<[u8; crate::seal::KEY_BYTES]>, Vec<u8>)>,
    ) -> Result<(), StoreError> {
        if self
            .verify_head_move_access_no_io(client, head, preloaded)
            .await?
        {
            return Ok(());
        }
        let owned = self.load_move_auth_keys_async().await?;
        let _ = self
            .verify_head_move_access_no_io(client, head, Some(&owned))
            .await?;
        Ok(())
    }

    /// Read and authenticate `<schema>.head` inside an active read transaction (`#259`, `#264`).
    pub(crate) async fn check_readable_head_auth<C: tokio_postgres::GenericClient>(
        &self,
        client: &C,
    ) -> Result<HeadRow, StoreError> {
        let head = crate::tx::check_readable_head_client(client, &self.schema).await?;
        self.verify_head_move_access(client, &head, None).await?;
        Ok(head)
    }

    /// Open a space write transaction bound to this context's `store_id` (if pinned) and
    /// authenticating any `mv:` move target row under `ATTEST_KEY` (`#252`, `#260`, `#271`, `#280`).
    /// Never runs keyring I/O while holding `<schema>.head FOR UPDATE`: when an unbound context has
    /// not yet observed `mv:`, it peeks `<schema>.head` unlocked first and preloads `(ATTEST_KEY,
    /// space_lookup)` before taking any write lock. If a concurrent move re-prepares the space
    /// into `mv:` between the unlocked peek and `lock_head`, the write lock is dropped immediately
    /// and `StoreError::Busy` is returned (with `seen_mv_store` set for immediate preload on retry).
    pub(crate) async fn begin_space_write_tx<'a>(
        &self,
        client: &'a mut tokio_postgres::Client,
        mode: crate::tx::TxMode,
    ) -> Result<(Transaction<'a>, HeadRow), StoreError> {
        if let Some((guard_mid, guard_sid)) = &self.move_writer_guard {
            let move_auth = self.load_move_auth_keys_async().await?;
            let tx = crate::tx::begin_write_tx(client, mode).await?;
            let head = crate::tx::lock_head(&tx, &self.schema).await?;
            if head.retired_move_id.is_some() {
                return Err(StoreError::Retired {
                    to: head.retired_target,
                });
            }
            if head.frozen_move_id.is_some() {
                return Err(StoreError::Frozen);
            }
            self.verify_copying_move_write_locked(&tx, &head, guard_mid, guard_sid, &move_auth)
                .await?;
            return Ok((tx, head));
        }
        let mut need_preload = self.needs_move_auth_preload();
        if !need_preload {
            let peek_tx = crate::tx::begin_read_tx(client, &TxAccess::Admin, false).await?;
            let peek = crate::tx::read_head_raw(&peek_tx, &self.schema).await?;
            drop(peek_tx);
            if peek.store_id.starts_with("mv:") {
                self.seen_mv_store
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                need_preload = true;
            }
        }
        let preloaded = if need_preload {
            Some(self.load_move_auth_keys_async().await?)
        } else {
            None
        };
        let (tx, head) = crate::tx::begin_space_write_tx_bound(
            client,
            &self.schema,
            mode,
            self.bound_store_id(),
        )
        .await?;
        if !self
            .verify_head_move_access_no_io(&tx, &head, preloaded.as_ref())
            .await?
        {
            drop(tx);
            return Err(StoreError::Busy);
        }
        Ok((tx, head))
    }
}
