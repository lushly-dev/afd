//! `store-root-rotate`: rotate the PostgreSQL keyring root key in the key service under keyring
//! admin credentials, rewrap every long-lived keyring entry, destroy the old root key, and reset
//! `keyring.root_age` (phase 6 specification, sections 4.7, 7.1 and 7.2; D149).
//!
//! CLI-only and operator-only in every auth mode (`COMMAND_NOT_EXPOSED` otherwise). Never prints
//! or returns secrets, passwords, key-service PINs, or key material.

use std::sync::Arc;

#[cfg(feature = "store-postgres")]
use afd::success;
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    failure,
};
use async_trait::async_trait;
use serde_json::Value;

#[cfg(feature = "store-postgres")]
use super::blocking;
use super::{Builtin, empty_input, returns_object};
#[cfg(feature = "store-postgres")]
use crate::backends::keyring_ops::{RootRotateOutcome, rotate_workspace_root_key};
use crate::store::Hub;
#[cfg(not(feature = "store-postgres"))]
use crate::store::codes;
#[cfg(feature = "store-postgres")]
use crate::store::command_error;
use crate::workspace::Workspace;

struct Handler {
    workspace: Arc<Workspace>,
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    stores: Hub,
}

fn cli_operator_only() -> CommandError {
    CommandError::new(
        afd::error_codes::COMMAND_NOT_EXPOSED,
        "store-root-rotate is CLI-only and operator-only",
    )
    .with_suggestion("Run `umbel call store-root-rotate` at the host's command line.")
    .with_retryable(false)
}

#[cfg(feature = "store-postgres")]
fn map_root_rotate_outcome(outcome: RootRotateOutcome) -> CommandResult<Value> {
    match outcome {
        RootRotateOutcome::Done(data) => success(data),
        RootRotateOutcome::CommittedWithCleanupFailure { error, data } => {
            let mut cmd_err = command_error(&error).with_retryable(false);
            cmd_err.suggestion = Some(
                "The new root key has ALREADY committed and is live; the retired root key is durably recorded in `umbel_keyring.pending_key_destructions`. Do NOT re-run `store-root-rotate`; restore key-service/keyring availability so pending destruction completes automatically on the next operation.".to_owned(),
            );
            if let Value::Object(map) = data {
                let mut details = cmd_err.details.take().unwrap_or_default();
                details.extend(map);
                cmd_err = cmd_err.with_details(details);
            }
            failure(cmd_err)
        }
        RootRotateOutcome::CommitUnknown { error, data } => {
            let mut cmd_err = command_error(&error).with_retryable(false);
            cmd_err.suggestion = Some(
                "The PostgreSQL COMMIT acknowledgement was lost and live keyring state could not be reconciled. Do NOT blindly re-run `store-root-rotate`; inspect `umbel call workspace-doctor` and `umbel_keyring.state` first to check whether `attemptedNewHandle` is already live.".to_owned(),
            );
            if let Value::Object(map) = data {
                let mut details = cmd_err.details.take().unwrap_or_default();
                details.extend(map);
                cmd_err = cmd_err.with_details(details);
            }
            failure(cmd_err)
        }
        RootRotateOutcome::RollbackCleanupFailed { error, data } => {
            let mut cmd_err = command_error(&error).with_retryable(false);
            cmd_err.suggestion = Some(
                "Root rotation rolled back so the previous root key remains active, but destroying the unused `attemptedNewHandle` in the key service failed. Do NOT blindly retry; inspect and clean up `attemptedNewHandle` in the key service before re-running `store-root-rotate`.".to_owned(),
            );
            if let Value::Object(map) = data {
                let mut details = cmd_err.details.take().unwrap_or_default();
                details.extend(map);
                cmd_err = cmd_err.with_details(details);
            }
            failure(cmd_err)
        }
        RootRotateOutcome::PreCommitFailureAfterStateRetirement { error, data } => {
            let mut cmd_err = command_error(&error).with_retryable(false);
            cmd_err.suggestion = Some(
                "Prior `state_lookup_prev` retirement and `@state` reindexing ALREADY committed before root rotation failed; the root key has not rotated yet. Resolve the underlying error and re-run `umbel call store-root-rotate` to complete root rotation.".to_owned(),
            );
            if let Value::Object(map) = data {
                let mut details = cmd_err.details.take().unwrap_or_default();
                details.extend(map);
                cmd_err = cmd_err.with_details(details);
            }
            failure(cmd_err)
        }
        RootRotateOutcome::StateRetirementCommitUnknown { error, data } => {
            let mut cmd_err = command_error(&error).with_retryable(false);
            cmd_err.suggestion = Some(
                "The COMMIT acknowledgement for `state_lookup_prev` retirement was lost and could not be reconciled; the root key has not rotated yet. Inspect `umbel_keyring.long_lived_keys` (`state_lookup_prev`) and `umbel call workspace-doctor`, then re-run `umbel call store-root-rotate` once availability is restored.".to_owned(),
            );
            if let Value::Object(map) = data {
                let mut details = cmd_err.details.take().unwrap_or_default();
                details.extend(map);
                cmd_err = cmd_err.with_details(details);
            }
            failure(cmd_err)
        }
    }
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, _input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(cli_operator_only());
        }
        // No host was sealed, which would have refused a workspace whose state is moving or moved.
        if let Err(error) = crate::backends::state::check_single_mode_markers(&self.workspace) {
            return error.into_result();
        }
        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            let stores = Arc::clone(&self.stores);
            let now_ms = context.clock().now();
            match blocking(move || {
                rotate_workspace_root_key(&workspace, &stores, now_ms)
                    .map_err(|e| command_error(&e))
            })
            .await
            {
                Ok(outcome) => map_root_rotate_outcome(outcome),
                Err(error) => failure(error),
            }
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            failure(
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "This umbel binary was built without the store-postgres feature",
                )
                .with_suggestion(
                    "Rebuild umbel with `--features store-postgres` to rotate a PostgreSQL keyring root key.",
                )
                .with_retryable(false),
            )
        }
    }
}

/// `store-root-rotate`: CLI-only, operator-only PostgreSQL keyring root key rotation.
pub(crate) fn store_root_rotate(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    let definition = CommandDefinition::new(
        "store-root-rotate",
        "Rotate the PostgreSQL keyring root key in the key service under keyring admin credentials (CLI-only, operator-only)",
        vec![],
        Handler { workspace, stores },
    )
    .with_category("store")
    .with_returns(returns_object(
        "old and new key-service handle labels, rewrapped long-lived count, generation, and rotation timestamp",
    ))
    .as_mutation()
    .with_expose(
        ExposeOptions::new()
            .with_palette(false)
            .with_mcp(false)
            .with_agent(false)
            .with_cli(true),
    );
    Builtin {
        definition,
        schema: empty_input(),
    }
}

#[cfg(all(test, feature = "store-postgres"))]
mod tests {
    use super::*;
    use serde_json::json;
    use umbel_store::StoreError;

    #[test]
    fn committed_cleanup_and_commit_unknown_failures_are_never_retryable() {
        let keyring_unavail =
            StoreError::Invalid("KEYRING_UNAVAILABLE: key service timeout".to_owned());
        // Sanity-check that `command_error` normally marks `KEYRING_UNAVAILABLE` retryable.
        assert_eq!(command_error(&keyring_unavail).retryable, Some(true));

        let cleanup_res = map_root_rotate_outcome(RootRotateOutcome::CommittedWithCleanupFailure {
            error: keyring_unavail.clone(),
            data: json!({
                "committed": true,
                "pendingDestruction": true,
                "oldHandle": "umbel-root-old",
                "newHandle": "umbel-root-new",
            }),
        });
        let cleanup_json = serde_json::to_value(&cleanup_res).expect("serialize cleanup failure");
        assert_eq!(cleanup_json["success"], false);
        assert_eq!(cleanup_json["error"]["code"], "KEYRING_UNAVAILABLE");
        assert_eq!(
            cleanup_json["error"]["retryable"], false,
            "committed cleanup failure must never inherit retryable=true (code={})",
            cleanup_json["error"]["code"]
        );
        assert_eq!(cleanup_json["error"]["details"]["committed"], true);
        assert_eq!(
            cleanup_json["error"]["details"]["newHandle"],
            "umbel-root-new"
        );

        let unknown_res = map_root_rotate_outcome(RootRotateOutcome::CommitUnknown {
            error: keyring_unavail.clone(),
            data: json!({
                "committed": "unknown",
                "attemptedNewHandle": "umbel-root-maybe",
            }),
        });
        let unknown_json = serde_json::to_value(&unknown_res).expect("serialize unknown failure");
        assert_eq!(unknown_json["success"], false);
        assert_eq!(unknown_json["error"]["code"], "KEYRING_UNAVAILABLE");
        assert_eq!(
            unknown_json["error"]["retryable"], false,
            "unknown COMMIT outcome must never be retryable (code={})",
            unknown_json["error"]["code"]
        );
        assert_eq!(unknown_json["error"]["details"]["committed"], "unknown");
        assert_eq!(
            unknown_json["error"]["details"]["attemptedNewHandle"],
            "umbel-root-maybe"
        );

        let rb_cleanup_res = map_root_rotate_outcome(RootRotateOutcome::RollbackCleanupFailed {
            error: keyring_unavail.clone(),
            data: json!({
                "committed": false,
                "commitUnknown": false,
                "cleanupFailed": true,
                "attemptedNewHandle": "umbel-root-orphan",
                "cleanupError": "failed to destroy rolled-back root handle `umbel-root-orphan`",
                "stateLookupPrevRetired": true,
            }),
        });
        let rb_json =
            serde_json::to_value(&rb_cleanup_res).expect("serialize rollback cleanup failure");
        assert_eq!(rb_json["success"], false);
        assert_eq!(rb_json["error"]["code"], "KEYRING_UNAVAILABLE");
        assert_eq!(
            rb_json["error"]["retryable"], false,
            "rollback cleanup failure leaving an orphan root handle must never be retryable (code={})",
            rb_json["error"]["code"]
        );
        assert_eq!(rb_json["error"]["details"]["committed"], false);
        assert_eq!(rb_json["error"]["details"]["cleanupFailed"], true);
        assert_eq!(rb_json["error"]["details"]["stateLookupPrevRetired"], true);
        assert_eq!(
            rb_json["error"]["details"]["attemptedNewHandle"],
            "umbel-root-orphan"
        );

        let post_retire_res =
            map_root_rotate_outcome(RootRotateOutcome::PreCommitFailureAfterStateRetirement {
                error: keyring_unavail.clone(),
                data: json!({
                    "committed": false,
                    "commitUnknown": false,
                    "stateLookupRotated": false,
                    "stateLookupPrevRetired": true,
                    "stateLookupPrevPendingRetirement": false,
                }),
            });
        let post_retire_json =
            serde_json::to_value(&post_retire_res).expect("serialize post-retirement failure");
        assert_eq!(post_retire_json["success"], false);
        assert_eq!(post_retire_json["error"]["retryable"], false);
        assert_eq!(post_retire_json["error"]["details"]["committed"], false);
        assert_eq!(
            post_retire_json["error"]["details"]["stateLookupPrevRetired"],
            true
        );

        let unk_retire_res =
            map_root_rotate_outcome(RootRotateOutcome::StateRetirementCommitUnknown {
                error: keyring_unavail,
                data: json!({
                    "committed": false,
                    "commitUnknown": true,
                    "stateLookupRotated": false,
                    "stateLookupPrevRetired": "unknown",
                    "stateLookupPrevPendingRetirement": false,
                }),
            });
        let unk_retire_json =
            serde_json::to_value(&unk_retire_res).expect("serialize unknown retirement failure");
        assert_eq!(unk_retire_json["success"], false);
        assert_eq!(unk_retire_json["error"]["retryable"], false);
        assert_eq!(unk_retire_json["error"]["details"]["committed"], false);
        assert_eq!(unk_retire_json["error"]["details"]["commitUnknown"], true);
        assert_eq!(
            unk_retire_json["error"]["details"]["stateLookupPrevRetired"],
            "unknown"
        );
    }
}
