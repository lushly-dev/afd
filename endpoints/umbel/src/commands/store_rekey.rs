//! `store-rekey`: start or drain epoch rotation on demand, destroy retired epochs early with an
//! explicit confirmation check, and/or rotate host keys (`state/keys/*` and keyring `host:*`)
//! (phase 6 specification, sections 4.7 and 7.1; D138, D149).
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
use serde_json::{Value, json};

#[cfg(feature = "store-postgres")]
use super::blocking;
use super::{Builtin, returns_object, validation_error};
#[cfg(feature = "store-postgres")]
use crate::backends::keyring_ops::{LiveCommandClock, RekeyOutcome, RekeyRequest, rekey_workspace};
use crate::store::Hub;
#[cfg(not(feature = "store-postgres"))]
use crate::store::codes;
#[cfg(feature = "store-postgres")]
use crate::store::command_error;
use crate::workspace::Workspace;

struct Handler {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    workspace: Arc<Workspace>,
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    stores: Hub,
}

fn cli_operator_only() -> CommandError {
    CommandError::new(
        afd::error_codes::COMMAND_NOT_EXPOSED,
        "store-rekey is CLI-only and operator-only",
    )
    .with_suggestion("Run `umbel call store-rekey all=true now=true` at the host's command line.")
    .with_retryable(false)
}

fn parse_bool_field(input: &Value, key: &str) -> Result<bool, CommandError> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(v)) => Ok(*v),
        Some(_) => Err(validation_error(
            format!("{key} must be a boolean"),
            &format!("Pass `{key}=true` or omit `{key}`."),
        )),
    }
}

#[cfg(feature = "store-postgres")]
fn map_rekey_outcome(outcome: RekeyOutcome) -> CommandResult<Value> {
    match outcome {
        RekeyOutcome::Done(data) => success(data),
        RekeyOutcome::PartialFailure { error, mut data } => {
            let mut cmd_err = command_error(&error);
            let mut any_committed_or_uncertain = false;
            let mut remaining_spaces: Vec<String> = Vec::new();
            if let Some(spaces) = data.get("spaces").and_then(Value::as_array) {
                for sp in spaces {
                    let allocated = sp.get("allocatedEpoch").is_some_and(|v| !v.is_null());
                    let intent = sp.get("intentEpoch").is_some_and(|v| !v.is_null());
                    let recovered = sp.get("recoveredEpoch").is_some_and(|v| !v.is_null());
                    let started = sp.get("startedEpoch").is_some_and(|v| !v.is_null());
                    let batches = sp.get("batchesRun").and_then(Value::as_u64).unwrap_or(0) > 0;
                    let rotated = sp.get("rowsRotated").and_then(Value::as_u64).unwrap_or(0) > 0;
                    let destroyed = sp
                        .get("destroyedEpochs")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty());
                    let uncertain = sp
                        .get("uncertainDestroyedEpochs")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty());
                    let in_use = sp
                        .get("epochsInUse")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty());
                    let commit_unknown = sp
                        .get("commitUnknown")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let cleanup_failed = sp
                        .get("cleanupFailed")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if allocated
                        || intent
                        || recovered
                        || started
                        || batches
                        || rotated
                        || destroyed
                        || uncertain
                        || commit_unknown
                        || cleanup_failed
                    {
                        any_committed_or_uncertain = true;
                    }
                    let completed = sp
                        .get("completed")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let destruction_completed = sp
                        .get("destructionCompleted")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    if (!completed
                        || !destruction_completed
                        || commit_unknown
                        || cleanup_failed
                        || uncertain
                        || in_use)
                        && let Some(name) = sp.get("space").and_then(Value::as_str)
                    {
                        remaining_spaces.push(name.to_owned());
                    }
                }
            }
            let marker_failed = data
                .pointer("/hostKeys/markerFailed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let sync_failed = data
                .pointer("/hostKeys/syncFailed")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let kr_commit_unknown = data
                .pointer("/hostKeys/keyringCommitUnknown")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let kr_state_mutated = data
                .pointer("/hostKeys/keyringStateMutated")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let kr_gen_unsaved = data
                .pointer("/hostKeys/keyringGenerationSaved")
                .and_then(Value::as_bool)
                == Some(false);
            let host_mutated = data
                .pointer("/hostKeys/localRotated")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
                || data
                    .pointer("/hostKeys/keyringRotated")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
            if marker_failed
                || sync_failed
                || kr_commit_unknown
                || kr_state_mutated
                || kr_gen_unsaved
                || host_mutated
            {
                any_committed_or_uncertain = true;
            }

            if any_committed_or_uncertain {
                // Never allow automated callers to replay `all=true now=true` onto spaces or host
                // keys that already committed or have an unknown COMMIT outcome.
                cmd_err = cmd_err.with_retryable(false);
            }
            if !remaining_spaces.is_empty()
                && let Some(obj) = data.as_object_mut()
            {
                obj.insert(
                    "remainingSpaces".to_owned(),
                    Value::Array(
                        remaining_spaces
                            .iter()
                            .cloned()
                            .map(Value::String)
                            .collect(),
                    ),
                );
            }

            if marker_failed {
                cmd_err.suggestion = Some(
                    "Re-run `umbel call store-rekey hostKeys=true` to republish a matching `(http.token, http.token.generation)` pair; restarting alone fails closed against a stale generation marker.".to_owned(),
                );
            } else if sync_failed {
                cmd_err.suggestion = Some(
                    "Local host keys were replaced, but syncing `state/keys/` failed; verify filesystem health and re-run `umbel call store-rekey hostKeys=true`.".to_owned(),
                );
            } else if kr_commit_unknown {
                cmd_err.suggestion = Some(
                    "PostgreSQL host-key COMMIT outcome is unknown; inspect `umbel call workspace-doctor` before deciding whether to re-run `store-rekey hostKeys=true`.".to_owned(),
                );
            } else if any_committed_or_uncertain && !remaining_spaces.is_empty() {
                cmd_err.suggestion = Some(format!(
                    "Some mutations already committed or have uncertain outcomes; do NOT blindly replay `all=true now=true`. Inspect `details.spaces` and target only the remaining space(s): {}.",
                    remaining_spaces.join(", ")
                ));
            }
            if let Value::Object(map) = data {
                // Merge the aggregate report into the primary error's existing details so
                // specified top-level fields (such as `epoch` and `rows` on
                // `KEYRING_EPOCH_IN_USE`) are preserved alongside `spaces` and `hostKeys`.
                let mut details = cmd_err.details.take().unwrap_or_default();
                details.extend(map);
                cmd_err = cmd_err.with_details(details);
            }
            failure(cmd_err)
        }
        RekeyOutcome::ConfirmationRequired {
            cutoff_rfc3339,
            candidates,
        } => {
            let mut details = std::collections::HashMap::new();
            details.insert(
                "destroyBefore".to_owned(),
                Value::String(cutoff_rfc3339.clone()),
            );
            details.insert("mutated".to_owned(), Value::Bool(false));
            details.insert(
                "candidateEpochs".to_owned(),
                Value::Array(
                    candidates
                        .iter()
                        .map(|c| {
                            json!({
                                "space": c.space,
                                "backend": c.backend,
                                "epoch": c.epoch,
                                "retiredAt": c.retired_at,
                            })
                        })
                        .collect(),
                ),
            );
            let count = candidates.len();
            failure(
                CommandError::new(
                    "CONFIRMATION_REQUIRED",
                    format!(
                        "Refusing to destroy {count} retired epoch(s) retired before \
                         {cutoff_rfc3339} without explicit confirmation; no changes were made"
                    ),
                )
                .with_suggestion(
                    "Verify that you want backups predating the cutoff to become permanently \
                     unreadable, then re-run with `confirmDestroy=true`.",
                )
                .with_details(details)
                .with_retryable(false),
            )
        }
    }
}

#[async_trait]
impl CommandHandler for Handler {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::access::is_operator(&context) {
            return failure(cli_operator_only());
        }
        let space = match input.get("space") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if !id.is_empty() => Some(id.clone()),
            Some(_) => {
                return failure(validation_error(
                    "space must be a non-empty space id".to_owned(),
                    "Pass a declared space id with `space=<id>` or use `all=true`.",
                ));
            }
        };
        let state = match parse_bool_field(&input, "state") {
            Ok(v) => v,
            Err(e) => return failure(e),
        };
        let all = match parse_bool_field(&input, "all") {
            Ok(v) => v,
            Err(e) => return failure(e),
        };
        let now_flag = match parse_bool_field(&input, "now") {
            Ok(v) => v,
            Err(e) => return failure(e),
        };
        let host_keys = match parse_bool_field(&input, "hostKeys") {
            Ok(v) => v,
            Err(e) => return failure(e),
        };
        let destroy_before = match input.get("destroyBefore") {
            None | Some(Value::Null) => None,
            Some(Value::String(ts)) if !ts.trim().is_empty() => Some(ts.clone()),
            Some(_) => {
                return failure(validation_error(
                    "destroyBefore must be an explicit RFC 3339 UTC timestamp string".to_owned(),
                    "Pass an explicit UTC instant such as `destroyBefore=2026-12-01T00:00:00Z` (no default).",
                ));
            }
        };
        let confirm_destroy = match parse_bool_field(&input, "confirmDestroy") {
            Ok(v) => v,
            Err(e) => return failure(e),
        };

        let target_modes = usize::from(space.is_some()) + usize::from(state) + usize::from(all);
        if target_modes > 1 {
            return failure(validation_error(
                "space, state=true, and all=true are mutually exclusive".to_owned(),
                "Pass at most one of `space=<id>`, `state=true`, or `all=true`.",
            ));
        }
        let has_epoch_target = space.is_some() || state || all;
        if confirm_destroy && destroy_before.is_none() {
            return failure(validation_error(
                "confirmDestroy=true requires an explicit destroyBefore UTC timestamp".to_owned(),
                "Pass `destroyBefore=YYYY-MM-DDTHH:MM:SSZ` alongside `confirmDestroy=true`, or omit `confirmDestroy`.",
            ));
        }
        if (now_flag || destroy_before.is_some()) && !has_epoch_target {
            return failure(validation_error(
                "now=true and destroyBefore require a target space or state=true".to_owned(),
                "Pass `space=<id>`, `state=true`, or `all=true` alongside `now=true` or `destroyBefore`.",
            ));
        }
        if !has_epoch_target && !host_keys {
            return failure(validation_error(
                "nothing to rekey: specify space, state=true, all=true, and/or hostKeys=true"
                    .to_owned(),
                "Run `umbel call store-rekey all=true now=true` or `umbel call store-rekey hostKeys=true`.",
            ));
        }

        #[cfg(feature = "store-postgres")]
        {
            let workspace = Arc::clone(&self.workspace);
            let stores = Arc::clone(&self.stores);
            let clock = LiveCommandClock::shared(context.clock.clone());
            let req = RekeyRequest {
                space,
                state,
                all,
                now: now_flag,
                host_keys,
                destroy_before,
                confirm_destroy,
            };
            match blocking(move || {
                rekey_workspace(&workspace, &stores, &req, clock).map_err(|e| command_error(&e))
            })
            .await
            {
                Ok(outcome) => map_rekey_outcome(outcome),
                Err(error) => failure(error),
            }
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            let _ = (
                space,
                state,
                all,
                now_flag,
                host_keys,
                destroy_before,
                confirm_destroy,
            );
            failure(
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    "This umbel binary was built without the store-postgres feature",
                )
                .with_suggestion(
                    "Rebuild umbel with `--features store-postgres` to rekey PostgreSQL spaces and host keys.",
                )
                .with_retryable(false),
            )
        }
    }
}

/// `store-rekey`: CLI-only, operator-only epoch rotation, early destruction, and host-key rotation.
pub(crate) fn store_rekey(workspace: Arc<Workspace>, stores: Hub) -> Builtin {
    let definition = CommandDefinition::new(
        "store-rekey",
        "Rotate PostgreSQL space epochs on demand, destroy retired epochs before an explicit UTC cutoff, or rotate host keys (CLI-only, operator-only)",
        vec![],
        Handler { workspace, stores },
    )
    .with_category("store")
    .with_returns(returns_object(
        "per-space epoch rotation/destruction summary and rotated host key names (never secret material)",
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
        schema: json!({
            "type": "object",
            "properties": {
                "space": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 63,
                    "description": "Single PostgreSQL-backed space to rekey (mutually exclusive with state=true and all=true)"
                },
                "state": {
                    "type": "boolean",
                    "description": "Rekey the PostgreSQL @state schema (mutually exclusive with space and all=true)"
                },
                "all": {
                    "type": "boolean",
                    "description": "Rekey every PostgreSQL-backed space and @state (when configured) in the workspace"
                },
                "now": {
                    "type": "boolean",
                    "description": "Start a new epoch immediately even if rotate_hours has not elapsed, and drain old epochs"
                },
                "hostKeys": {
                    "type": "boolean",
                    "description": "Rotate local host keys under state/keys/ and host:* keyring entries"
                },
                "destroyBefore": {
                    "type": "string",
                    "minLength": 20,
                    "maxLength": 64,
                    "description": "Explicit RFC 3339 UTC timestamp (YYYY-MM-DDTHH:MM:SSZ) before which retired epochs may be destroyed early (no default; requires confirmDestroy=true)"
                },
                "confirmDestroy": {
                    "type": "boolean",
                    "description": "Explicit confirmation required alongside destroyBefore before any early epoch destruction or mutation occurs"
                }
            },
            "additionalProperties": false,
        }),
    }
}

#[cfg(all(test, feature = "store-postgres"))]
mod tests {
    use super::*;
    use umbel_store::StoreError;

    #[test]
    fn partial_rekey_with_committed_space_marks_error_non_retryable_and_lists_remaining_spaces() {
        // Sanity-check that `StoreError::Busy` is normally retryable.
        assert_eq!(command_error(&StoreError::Busy).retryable, Some(true));

        let res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Busy,
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "startedEpoch": 2,
                        "rowsRotated": 5,
                        "completed": true,
                        "destroyedEpochs": [],
                        "uncertainDestroyedEpochs": [],
                        "error": null
                    },
                    {
                        "space": "beta",
                        "startedEpoch": null,
                        "rowsRotated": 0,
                        "completed": false,
                        "destroyedEpochs": [],
                        "uncertainDestroyedEpochs": [],
                        "error": { "code": "STORE_BUSY", "message": "busy" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let val = serde_json::to_value(&res).expect("serialize partial rekey");
        assert_eq!(val["success"], false);
        assert_eq!(
            val["error"]["retryable"], false,
            "partial rekey after committed space must never be retryable: {val}"
        );
        assert_eq!(val["error"]["details"]["remainingSpaces"], json!(["beta"]));
        assert!(
            val["error"]["suggestion"]
                .as_str()
                .unwrap_or_default()
                .contains("beta")
        );

        // Zero-row committed batch retiring an empty old epoch (`batchesRun: 1, rowsRotated: 0`)
        // followed by a sibling space `STORE_BUSY` must ALSO be non-retryable.
        let zero_row_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Busy,
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "startedEpoch": null,
                        "batchesRun": 1,
                        "rowsRotated": 0,
                        "completed": true,
                        "destroyedEpochs": [],
                        "uncertainDestroyedEpochs": [],
                        "error": null
                    },
                    {
                        "space": "beta",
                        "startedEpoch": null,
                        "batchesRun": 0,
                        "rowsRotated": 0,
                        "completed": false,
                        "destroyedEpochs": [],
                        "uncertainDestroyedEpochs": [],
                        "error": { "code": "STORE_BUSY", "message": "busy" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let zero_val = serde_json::to_value(&zero_row_res).expect("serialize zero-row partial");
        assert_eq!(zero_val["error"]["retryable"], false);
        assert_eq!(
            zero_val["error"]["details"]["remainingSpaces"],
            json!(["beta"])
        );

        // Unknown-COMMIT failure on space allocation (`commitUnknown: true`) must serialize at the
        // command boundary with `retryable: false` and `details.spaces[0].commitUnknown: true`.
        let unk_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Invalid("epoch key COMMIT outcome unknown".to_owned()),
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "startedEpoch": null,
                        "batchesRun": 0,
                        "rowsRotated": 0,
                        "completed": false,
                        "destroyedEpochs": [],
                        "uncertainDestroyedEpochs": [],
                        "commitUnknown": true,
                        "error": { "code": "VALIDATION_ERROR", "message": "epoch key COMMIT outcome unknown" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let unk_val = serde_json::to_value(&unk_res).expect("serialize unknown commit rekey");
        assert_eq!(unk_val["error"]["retryable"], false);
        assert_eq!(
            unk_val["error"]["details"]["spaces"][0]["commitUnknown"],
            true
        );

        // Keyring epoch allocation that committed BEFORE content `head` switch failed
        // (`allocatedEpoch: 2`, `startedEpoch: null`, `commitUnknown: false`) must STILL disable
        // automatic retries (`retryable: false`) and surface `details.spaces[0].allocatedEpoch`.
        let alloc_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Unavailable { retryable: true },
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "allocatedEpoch": 2,
                        "startedEpoch": null,
                        "batchesRun": 0,
                        "rowsRotated": 0,
                        "completed": false,
                        "destroyedEpochs": [],
                        "uncertainDestroyedEpochs": [],
                        "commitUnknown": false,
                        "error": { "code": "STORE_UNAVAILABLE", "message": "content head update timed out" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let alloc_val =
            serde_json::to_value(&alloc_res).expect("serialize allocated epoch partial");
        assert_eq!(alloc_val["error"]["retryable"], false);
        assert_eq!(
            alloc_val["error"]["details"]["spaces"][0]["allocatedEpoch"],
            2
        );

        // Recovering an already-linked `files` epoch (`PendingCreate -> Created`,
        // `allocatedEpoch: null`, `recoveredEpoch: 2`) or failing HSM rollback cleanup
        // (`cleanupFailed: true`, `commitUnknown: false`) or mutating `files` host-key state
        // (`keyringStateMutated: true`) must each disable automatic retries (`retryable: false`).
        let rec_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Unavailable { retryable: true },
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "allocatedEpoch": null,
                        "recoveredEpoch": 2,
                        "startedEpoch": null,
                        "batchesRun": 0,
                        "rowsRotated": 0,
                        "completed": false,
                        "destroyedEpochs": [],
                        "uncertainDestroyedEpochs": [],
                        "commitUnknown": false,
                        "cleanupFailed": false,
                        "error": { "code": "STORE_UNAVAILABLE", "message": "head switch failed" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "keyringStateMutated": false,
                    "keyringGenerationSaved": true,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let rec_val = serde_json::to_value(&rec_res).expect("serialize recovered epoch partial");
        assert_eq!(rec_val["error"]["retryable"], false);
        assert_eq!(
            rec_val["error"]["details"]["spaces"][0]["allocatedEpoch"],
            serde_json::Value::Null
        );
        assert_eq!(
            rec_val["error"]["details"]["spaces"][0]["recoveredEpoch"],
            2
        );

        let cleanup_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Unavailable { retryable: true },
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "allocatedEpoch": null,
                        "recoveredEpoch": null,
                        "startedEpoch": null,
                        "batchesRun": 0,
                        "rowsRotated": 0,
                        "completed": false,
                        "destroyedEpochs": [],
                        "uncertainDestroyedEpochs": [],
                        "commitUnknown": false,
                        "cleanupFailed": true,
                        "error": { "code": "STORE_UNAVAILABLE", "message": "rollback cleanup failed" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "keyringStateMutated": false,
                    "keyringGenerationSaved": true,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let cleanup_val =
            serde_json::to_value(&cleanup_res).expect("serialize cleanup failure partial");
        assert_eq!(cleanup_val["error"]["retryable"], false);
        assert_eq!(
            cleanup_val["error"]["details"]["spaces"][0]["cleanupFailed"],
            true
        );

        let state_mut_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Unavailable { retryable: true },
            data: json!({
                "spaces": [],
                "hostKeys": {
                    "requested": true,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "keyringStateMutated": true,
                    "keyringGenerationSaved": true,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let state_mut_val =
            serde_json::to_value(&state_mut_res).expect("serialize state mutated partial");
        assert_eq!(state_mut_val["error"]["retryable"], false);

        // Persisting a `files` `PendingCreate` intent before key publication (`intentEpoch: 2`,
        // `allocatedEpoch: null`) must disable retries without reporting an unpublished key.
        let intent_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Unavailable { retryable: true },
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "allocatedEpoch": null,
                        "intentEpoch": 2,
                        "recoveredEpoch": null,
                        "startedEpoch": null,
                        "batchesRun": 0,
                        "rowsRotated": 0,
                        "completed": false,
                        "destroyedEpochs": [],
                        "epochsInUse": [],
                        "uncertainDestroyedEpochs": [],
                        "commitUnknown": false,
                        "cleanupFailed": false,
                        "error": { "code": "STORE_UNAVAILABLE", "message": "link failed" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "keyringStateMutated": false,
                    "keyringGenerationSaved": true,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let intent_val = serde_json::to_value(&intent_res).expect("serialize intent partial");
        assert_eq!(intent_val["error"]["retryable"], false);
        assert_eq!(
            intent_val["error"]["details"]["spaces"][0]["allocatedEpoch"],
            serde_json::Value::Null
        );
        assert_eq!(
            intent_val["error"]["details"]["spaces"][0]["intentEpoch"],
            2
        );

        // A space whose final rotation batch already committed (`completed: true`) with only a
        // post-commit acknowledgement error (no uncertain/in-use/cleanup failure) must preserve
        // `completed: true` and NOT appear in `remainingSpaces`.
        let done_err_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Unavailable { retryable: true },
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "allocatedEpoch": 2,
                        "startedEpoch": 2,
                        "batchesRun": 1,
                        "rowsRotated": 4,
                        "remainingRows": 0,
                        "completed": true,
                        "destroyedEpochs": [],
                        "epochsInUse": [],
                        "uncertainDestroyedEpochs": [],
                        "commitUnknown": false,
                        "cleanupFailed": false,
                        "error": { "code": "STORE_UNAVAILABLE", "message": "mark_epoch_retired failed" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "keyringStateMutated": false,
                    "keyringGenerationSaved": true,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let done_err_val = serde_json::to_value(&done_err_res).expect("serialize done_err");
        assert_eq!(done_err_val["error"]["retryable"], false);
        assert_eq!(
            done_err_val["error"]["details"]["spaces"][0]["completed"],
            true
        );
        assert!(
            done_err_val["error"]["details"]
                .get("remainingSpaces")
                .is_none(),
            "already-completed space must not be listed in remainingSpaces: {done_err_val}"
        );

        // A space whose rotation completed (`completed: true`) but whose post-rotation destruction
        // phase failed (`destructionCompleted: false`, e.g. `list_epochs` failed before inspecting
        // candidates) MUST preserve `completed: true` while STILL appearing in `remainingSpaces`.
        let dest_err_res = map_rekey_outcome(RekeyOutcome::PartialFailure {
            error: StoreError::Unavailable { retryable: true },
            data: json!({
                "spaces": [
                    {
                        "space": "alpha",
                        "allocatedEpoch": 2,
                        "startedEpoch": 2,
                        "batchesRun": 1,
                        "rowsRotated": 4,
                        "remainingRows": 0,
                        "completed": true,
                        "destructionCompleted": false,
                        "destroyedEpochs": [],
                        "epochsInUse": [],
                        "uncertainDestroyedEpochs": [],
                        "commitUnknown": false,
                        "cleanupFailed": false,
                        "error": { "code": "STORE_UNAVAILABLE", "message": "list_epochs failed" }
                    }
                ],
                "hostKeys": {
                    "requested": false,
                    "localRotated": [],
                    "keyringRotated": [],
                    "keyringCommitUnknown": false,
                    "keyringStateMutated": false,
                    "keyringGenerationSaved": true,
                    "markerFailed": false,
                    "syncFailed": false
                }
            }),
        });
        let dest_err_val = serde_json::to_value(&dest_err_res).expect("serialize dest_err");
        assert_eq!(dest_err_val["error"]["retryable"], false);
        assert_eq!(
            dest_err_val["error"]["details"]["spaces"][0]["completed"],
            true
        );
        assert_eq!(
            dest_err_val["error"]["details"]["spaces"][0]["destructionCompleted"],
            false
        );
        assert_eq!(
            dest_err_val["error"]["details"]["remainingSpaces"],
            json!(["alpha"])
        );

        // `annotate_backend_error` must preserve `KEYRING_UNAVAILABLE` prefix and retryable=true.
        let annotated = crate::backends::keyring_ops::annotate_backend_error(
            "b1",
            "keyring cluster separation check failed",
            StoreError::Invalid("KEYRING_UNAVAILABLE: key service unreachable".to_owned()),
        );
        let cmd_err = command_error(&annotated);
        assert_eq!(cmd_err.code, "KEYRING_UNAVAILABLE");
        assert_eq!(cmd_err.retryable, Some(true));
        assert!(
            cmd_err.message.contains("backends.b1"),
            "expected backend id in message: {}",
            cmd_err.message
        );
    }
}
