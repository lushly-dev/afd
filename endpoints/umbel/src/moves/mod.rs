//! Backend migration operations: host `@state` moves (`--state`) plus per-space moves
//! (`store-move <space> --to <backend>`, `store-move-abort`, configuration-driven switch,
//! four-step keys-first source retirement, crash recovery, and the `spaces.moves` doctor check;
//! phase 6 specification, sections 2.3, 4.9, 6, 7.1, 7.2, 7.4; D144, D240).

pub(crate) mod channel;
pub(crate) mod doctor;
pub(crate) mod errors;
#[cfg(all(test, feature = "store-embedded", feature = "store-postgres"))]
mod guard_tests;
#[cfg(feature = "store-postgres")]
mod inventory;
pub(crate) mod ops;
pub(crate) mod reconcile;
pub(crate) mod record;
pub(crate) mod recovery;
mod space_move;
#[cfg(feature = "store-postgres")]
pub(crate) mod state;
#[cfg(feature = "store-postgres")]
pub(crate) mod state_abort;
#[cfg(feature = "store-postgres")]
mod verify;

#[cfg(not(feature = "store-postgres"))]
pub(crate) use doctor::SPACES_MOVES_CHECK;
pub(crate) use doctor::{any_embedded_move_marks, check_spaces_moves_config};
#[cfg(any(test, feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use reconcile::move_error_to_store_error;
#[cfg(feature = "store-embedded")]
pub(crate) use reconcile::reconcile_space_for_backup;
pub(crate) use reconcile::{
    CleanMoveCache, MoveError, move_error_to_command_error, reconcile_space_on_open,
};
#[cfg(feature = "store-embedded")]
pub(crate) use recovery::check_peer_backends_not_moving_for_restore;
#[cfg(feature = "store-postgres")]
pub(crate) use space_move::{MoveTarget, run_store_move, run_store_move_abort};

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
