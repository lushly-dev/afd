//! Backend migration operations (phase 6 specification, section 6).

#[cfg(feature = "store-postgres")]
mod inventory;
#[cfg(feature = "store-postgres")]
pub(crate) mod state;
#[cfg(feature = "store-postgres")]
pub(crate) mod state_abort;
#[cfg(feature = "store-postgres")]
mod verify;

/// Preflight for direct-CLI `store-move-abort --state`: creates no workspace, move, or serve
/// locks, no marker, and no journal (PKCS#11 keyring authentication may create node-local
/// `state/locks/pkcs11-*.lock`). Returns `Ok(Some(guard))` for an eligible pre-receipt
/// `copy`-phase abort (binding intent append and handler execution to the same `move_id` and
/// destination PG move lease + receipt re-check), `Ok(None)` in non-PG builds (where
/// `store-move-abort` is a pure refusal stub), or `Err(refusal)` directly.
#[cfg(feature = "cli")]
pub(crate) async fn preflight_direct_cli_abort(
    workspace: &std::sync::Arc<crate::workspace::Workspace>,
) -> Result<Option<crate::journal_policy::AbortPolicyGuard>, afd::CommandError> {
    #[cfg(feature = "store-postgres")]
    {
        let ws = std::sync::Arc::clone(workspace);
        let res = tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| state_abort::preflight_state_move_abort(&ws))
        })
        .await
        .map_err(|err| {
            afd::CommandError::new(
                afd::error_codes::INTERNAL_ERROR,
                format!("store-move-abort preflight task failed: {err}"),
            )
        })?;
        res.map(|eligible| {
            Some(crate::journal_policy::AbortPolicyGuard {
                expected_move_id: eligible.move_id,
                lock_and_verify_no_receipt: eligible.lock_and_verify_no_receipt,
            })
        })
        .map_err(|err| crate::store::command_error(&err))
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = workspace;
        Ok(None)
    }
}
