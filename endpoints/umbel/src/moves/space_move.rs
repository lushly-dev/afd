//! Per-space move orchestration (`store-move <space> --to <backend>` and `store-move-abort <space>`).

#[cfg(feature = "store-postgres")]
use std::time::Duration;

#[cfg(feature = "store-postgres")]
use afd::CommandError;
#[cfg(feature = "store-postgres")]
use serde_json::{Value, json};
#[cfg(feature = "store-postgres")]
use umbel_store::conformance::CertificationScope;
#[cfg(feature = "store-postgres")]
use umbel_store::{FreezeMark, RetiredMark, StoreError};
#[cfg(feature = "store-postgres")]
use umbel_store_postgres::{
    ATTEST_KEY, NAMING_KEY, PgMoveDigestMode, SchemaName, compute_pg_move_content_digest,
    migrate_space, prepare_pg_move_target, register_space, space_lookup_bytes, space_schema_exists,
    stream_pg_frozen_export,
};
#[cfg(feature = "store-postgres")]
use zeroize::Zeroizing;

#[cfg(feature = "store-postgres")]
use crate::backends::cert_error_to_command_error;
#[cfg(feature = "store-postgres")]
use crate::backends::postgres::{connect_backend_admin, find_backend, map_keyring_unavailable};
#[cfg(feature = "store-postgres")]
use crate::commands::validation_error;
#[cfg(feature = "store-postgres")]
use crate::store::{Hub, SpaceStores, codes, command_error};
#[cfg(feature = "store-postgres")]
use crate::workspace::{EMBEDDED_BACKEND, Instances, SpaceId, Workspace};

#[cfg(feature = "store-postgres")]
use super::channel::copy_space_between_backends;
#[cfg(feature = "store-postgres")]
use super::ops::{
    SwitchCasOutcome, effective_now_ms, inspect_backend_move_state, load_verified_move_record,
    persist_verified_move_record_cas, retire_backend_for_move, thaw_backend_for_move,
};
#[cfg(feature = "store-postgres")]
use super::reconcile::{
    MoveError, abort_target_and_thaw_source, move_error_to_command_error, reconcile_locked,
};
#[cfg(feature = "store-postgres")]
use super::record::{
    MOVE_RECORD_VERSION, MoveEnd, MoveHeads, MoveLock, MoveRecord, MoveState, crash_point,
    format_utc_millis, generate_move_id, pause_point,
};
#[cfg(feature = "store-postgres")]
use super::{channel, ops, reconcile, record, recovery};

/// What `store-move` is moving. Step 9 (`#3317`) extends this enum with host state (`--state`).
#[cfg(feature = "store-postgres")]
pub(crate) enum MoveTarget {
    Space(SpaceId),
}

/// Execute `store-move` for `target` to `to_backend` (CLI-only, operator-only; section 6.3).
///
/// Holds the per-space exclusive `MoveLock` only around the short atomic state transitions
/// (authority check + freeze + target preparation, and final `copying -> verified` or error
/// auto-abort), releasing it during the copy + verification phase so concurrent reads on the
/// frozen source succeed and concurrent writes fail immediately with retryable `SPACE_MOVING`.
#[cfg(feature = "store-postgres")]
pub(crate) fn run_store_move(
    workspace: &Workspace,
    stores: &Hub,
    target: MoveTarget,
    to_backend: &str,
    clock: &dyn afd::Clock,
) -> Result<Value, CommandError> {
    let MoveTarget::Space(space) = target;
    let source_backend = workspace.config().backends.backend_of(&space).to_owned();
    validate_move_endpoints(
        workspace,
        &space,
        &source_backend,
        to_backend,
        cfg!(feature = "store-embedded"),
    )?;

    let pg_hub = stores.pg_hub();

    // Verify PostgreSQL target (or source) certification before taking locks or mutating anything.
    if to_backend != EMBEDDED_BACKEND {
        pg_hub
            .verify_backend(to_backend, CertificationScope::Space)
            .map_err(|err| cert_error_to_command_error(&err, true))?;
    }
    if source_backend != EMBEDDED_BACKEND {
        pg_hub
            .verify_backend(&source_backend, CertificationScope::Space)
            .map_err(|err| cert_error_to_command_error(&err, true))?;
    }

    let (keyring, _, _) = pg_hub
        .keyring()
        .map_err(|e| command_error(&map_keyring_unavailable(e)))?;
    let naming_key = keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(|e| command_error(&map_keyring_unavailable(e)))?;
    let attest_key = keyring
        .load_long_lived_key(ATTEST_KEY)
        .map_err(|e| command_error(&map_keyring_unavailable(e)))?;

    let timeout = Duration::from_millis(workspace.config().store.lock_timeout_ms);

    // -------------------------------------------------------------------------
    // Phase A (exclusive MoveLock): establish source authority, freeze source,
    // snapshot heads/digest, and durably prepare target with `copying` record.
    // -------------------------------------------------------------------------
    let (source_stores, mut record, frozen_ms) = {
        let _lock = MoveLock::lock_exclusive(workspace.root(), space.as_str(), timeout)
            .map_err(|e| command_error(&e))?;

        // Establish that the configured source is authoritative before reading or freezing it:
        // refuses retired sources, `copying`/`aborted` unfinished targets, and empty targets whose
        // source is still frozen; rolls forward `verified`/`switched` targets cleanly.
        reconcile_locked(
            workspace,
            pg_hub,
            &space,
            &source_backend,
            &attest_key,
            &naming_key,
            stores.host_now_fn(),
        )
        .map_err(|e| move_error_to_command_error(&e, true))?;

        let src_state = inspect_backend_move_state(
            workspace,
            pg_hub,
            &space,
            &source_backend,
            &attest_key,
            &naming_key,
        )
        .map_err(|e| move_error_to_command_error(&e, true))?;
        if let Some(rmark) = src_state.retired {
            return Err(move_error_to_command_error(
                &MoveError::Moved {
                    to: rmark.target_backend,
                    move_id: Some(rmark.move_id),
                },
                true,
            ));
        }
        if let Some(fmark) = src_state.frozen {
            return Err(CommandError::new(
                codes::SPACE_MOVING,
                format!(
                    "space `{space}` is already frozen for move `{}` to `{}`",
                    fmark.move_id, fmark.target_backend
                ),
            )
            .with_suggestion(format!(
                "Finish the existing move or run `umbel call store-move-abort space={space}` first."
            ))
            .with_retryable(true));
        }
        if let Some(rec) = &src_state.latest_move
            && rec.state != MoveState::Retired
        {
            return Err(move_error_to_command_error(
                &MoveError::Unsynced {
                    move_id: Some(rec.id.clone()),
                    reason: format!(
                        "source backend `{source_backend}` still carries non-retired move `{}` in state `{}`",
                        rec.id,
                        rec.state.as_str()
                    ),
                },
                true,
            ));
        }

        // Open source space handles before provisioning target or freezing, pinning PostgreSQL
        // source handles to `src_state.store_id` so a stale open cannot freeze a replacement
        // incarnation (`#198`).
        let source_stores = open_stores_on_backend(
            workspace,
            stores,
            &space,
            &source_backend,
            src_state.store_id.as_deref(),
        )?;
        // Capture the live document `store_id` AFTER opening `source_stores` (for a memory-only
        // embedded space, opening `source_stores` creates `store.sqlite3` with its own `store_id`
        // distinct from `src_state.store_id` read earlier from `memory.sqlite3`).
        let opened_source_store_id: Option<String> = if source_backend == EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                source_stores
                    .sqlite
                    .as_ref()
                    .and_then(|s| s.store_id().ok())
                    .or_else(|| src_state.store_id.clone())
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                src_state.store_id.clone()
            }
        } else {
            src_state.store_id.clone()
        };

        // Ensure the target PostgreSQL space schema exists only after `reconcile_locked` and
        // source refusal checks pass so a refused move never leaves an empty registered schema.
        if to_backend != EMBEDDED_BACKEND {
            ensure_target_pg_schema(workspace, pg_hub, &space, to_backend, &naming_key)?;
        }

        // 1. Sample the freeze timestamp immediately before freezing so setup/provisioning never
        //    eats into the freeze allowance (`#236`), then freeze source durably.
        let frozen_ms = effective_now_ms(workspace, pg_hub, clock.now())
            .map_err(|e| move_error_to_command_error(&e, true))?;
        let move_id = generate_move_id().map_err(|e| command_error(&e))?;
        let frozen_at = format_utc_millis(frozen_ms);
        source_stores
            .admin
            .freeze(FreezeMark {
                move_id: move_id.clone(),
                target_backend: to_backend.to_owned(),
                frozen_at: frozen_at.clone(),
            })
            .map_err(|e| command_error(&e))?;
        stores.evict_space(space.as_str());
        crash_point("move-after-freeze");
        pause_point("move-after-freeze");

        // 2. Read frozen source identity, heads, and content digest. On any error after durable
        //    freeze, thaw guarded by `move_id` while we still hold `MoveLock`.
        let pre_read: Result<(String, MoveHeads, String), StoreError> = (|| {
            if source_backend == EMBEDDED_BACKEND {
                let pre_snap = source_stores.admin.snapshot()?;
                let sid = pre_snap.store_id().to_owned();
                let heads = pre_snap.heads();
                let digest = channel::move_content_digest(pre_snap.as_ref())?;
                drop(pre_snap);
                Ok((
                    sid,
                    MoveHeads {
                        documents: heads.documents,
                        memory: heads.memory,
                    },
                    digest.as_str().to_owned(),
                ))
            } else {
                let src_pg = source_stores.pg_admin.as_ref().ok_or_else(|| {
                    StoreError::Io("source PostgreSQL space is missing its admin handle".to_owned())
                })?;
                let head = src_pg.context().read_head_hint()?;
                let digest = stream_pg_frozen_export(
                    src_pg.context(),
                    &move_id,
                    &head.store_id,
                    |_| Ok(()),
                )?;
                Ok((
                    head.store_id,
                    MoveHeads {
                        documents: head.doc_rev,
                        memory: head.memory_rev,
                    },
                    digest.as_str().to_owned(),
                ))
            }
        })();
        let (source_store_id, move_heads, content_digest_str) = match pre_read {
            Ok(vals) => vals,
            Err(err) => {
                let cleanup_res = thaw_backend_for_move(
                    workspace,
                    pg_hub,
                    &space,
                    &source_backend,
                    &move_id,
                    opened_source_store_id.as_deref(),
                );
                stores.evict_space(space.as_str());
                let mut cmd_err = command_error(&err);
                match cleanup_res {
                    Ok(true) => {}
                    Ok(false) => {
                        cmd_err.suggestion = Some(format!(
                            "Source thaw after pre-read failure did not match the freeze mark; run `umbel call store-move-abort space={space}` or `workspace-doctor`."
                        ));
                    }
                    Err(cleanup_err) => {
                        cmd_err.suggestion = Some(format!(
                            "Source thaw after pre-read failure did not complete ({cleanup_err:?}); run `umbel call store-move-abort space={space}` or `workspace-doctor`."
                        ));
                    }
                }
                return Err(cmd_err);
            }
        };

        // 3. Prepare target backend and write signed `copying` move record atomically.
        let mut record = MoveRecord {
            version: MOVE_RECORD_VERSION,
            id: move_id.clone(),
            space: space.as_str().to_owned(),
            from: MoveEnd {
                backend: source_backend.clone(),
                store_id: source_store_id.clone(),
            },
            to: MoveEnd {
                backend: to_backend.to_owned(),
                store_id: String::new(),
            },
            digest: content_digest_str,
            heads: move_heads,
            state: MoveState::Copying,
            frozen_at,
            copied_at: None,
            switched_at: None,
            retired_at: None,
            mac: String::new(),
        };

        pause_point("move-before-prepare");
        let prep_result = prepare_target_backend(
            workspace,
            pg_hub,
            &space,
            to_backend,
            &mut record,
            &attest_key,
            &naming_key,
            frozen_ms,
        );
        let target_store_id = match prep_result {
            Ok(sid) => sid,
            Err(err) => {
                // Inspect the durable target decision before thawing: thaw ONLY on verified
                // absence of a committed `copying` record. If durable target inspection itself
                // fails (indeterminate outcome after a lost commit acknowledgement), preserve the
                // freeze and return a retryable recovery error so the source never accepts writes
                // alongside an orphaned `copying` target.
                match load_verified_move_record(
                    workspace,
                    pg_hub,
                    &space,
                    to_backend,
                    &move_id,
                    &attest_key,
                    &naming_key,
                ) {
                    Ok(durable_target) => {
                        // Even when `load_verified_move_record` returns `Ok(None)`, route through
                        // `abort_target_and_thaw_source(..., None, ...)` instead of thawing
                        // directly: after a lost PostgreSQL commit acknowledgement an ordinary
                        // `SELECT` can miss an in-flight prepare transaction, whereas the
                        // primary-key-serialized `aborted-before-prepare` tombstone either blocks
                        // the prepare or discovers and aborts the committed row before thawing.
                        let durable_frozen_at = durable_target
                            .as_ref()
                            .map_or_else(|| record.frozen_at.clone(), |r| r.frozen_at.clone());
                        let cleanup_res = abort_target_and_thaw_source(
                            workspace,
                            pg_hub,
                            &space,
                            &source_backend,
                            to_backend,
                            &move_id,
                            Some(&source_store_id),
                            Some(&durable_frozen_at),
                            durable_target,
                            &attest_key,
                            &naming_key,
                            frozen_ms,
                        );
                        stores.evict_space(space.as_str());
                        let mut cmd_err = err;
                        match cleanup_res {
                            Ok(outcome) if outcome.source_thawed => {}
                            Ok(outcome) => {
                                cmd_err.suggestion = Some(format!(
                                    "Target preparation failed and cleanup was partial (target_retired={}, source_thawed={}); run `umbel call store-move-abort space={space}` or `workspace-doctor`.",
                                    outcome.target_retired(),
                                    outcome.source_thawed,
                                ));
                            }
                            Err(cleanup_err @ MoveError::Moved { .. }) => {
                                return Err(move_error_to_command_error(&cleanup_err, true));
                            }
                            Err(cleanup_err) => {
                                cmd_err.suggestion = Some(format!(
                                    "Target abort/source thaw after preparation failure did not complete ({cleanup_err:?}); source remains frozen. Run `umbel call store-move-abort space={space}` or `workspace-doctor`."
                                ));
                            }
                        }
                        return Err(cmd_err);
                    }
                    Err(inspect_err) => {
                        stores.evict_space(space.as_str());
                        return Err(CommandError::new(
                            codes::STORE_UNAVAILABLE,
                            format!(
                                "target `{to_backend}` preparation failed ({}) and its durable move state could not be verified ({inspect_err:?}); source remains frozen",
                                err.message
                            ),
                        )
                        .with_suggestion(format!(
                            "Restore connectivity to `{to_backend}` and run `umbel call store-move-abort space={space}` to clean up safely."
                        ))
                        .with_retryable(true));
                    }
                }
            }
        };
        record.to.store_id = target_store_id;
        crash_point("move-after-copying-record");

        (source_stores, record, frozen_ms)
    };
    // MoveLock is now released while copying and verifying so concurrent reads on the frozen
    // source succeed and concurrent writes fail immediately with retryable `SPACE_MOVING`.

    // -------------------------------------------------------------------------
    // Phase B (unlocked): stream copy + rewrap memory keys + verify target.
    // Target archive, graph, and index writes are bound to `(record.id,
    // record.to.store_id, state == "copying")`. On ANY failure after `copying`
    // is recorded, re-acquire MoveLock, run the keys-first abort path (`aborted`
    // + retire target + guarded thaw source), and return the original error
    // (section 6.3 step 3) with accurate cleanup status.
    // -------------------------------------------------------------------------
    pause_point("move-during-copy");

    let phase_b: Result<channel::CopySummary, CommandError> = (|| {
        let target_stores = open_stores_on_backend_for_move(
            workspace,
            stores,
            &space,
            to_backend,
            &record.id,
            &record.to.store_id,
        )?;
        let copy = copy_space_between_backends(
            workspace,
            &space,
            &record.id,
            &source_backend,
            &record.from.store_id,
            to_backend,
            &record.to.store_id,
            &source_stores,
            &target_stores,
            &keyring,
            frozen_ms,
        )
        .map_err(|e| command_error(&e))?;
        crash_point("move-after-copy");
        pause_point("move-before-verify");

        let check_report = if to_backend == EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                let emb_admin = target_stores.embedded_admin.as_ref().ok_or_else(|| {
                    command_error(&StoreError::Io(
                        "target embedded space is missing its admin handle".to_owned(),
                    ))
                })?;
                emb_admin
                    .check_for_move(&record.id, &record.to.store_id, &["copying"])
                    .map_err(|e| command_error(&e))?
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                target_stores.admin.check().map_err(|e| command_error(&e))?
            }
        } else {
            let pg_admin = target_stores.pg_admin.as_ref().ok_or_else(|| {
                command_error(&StoreError::Io(
                    "target PostgreSQL space is missing its admin handle".to_owned(),
                ))
            })?;
            pg_admin.check_streaming().map_err(|e| command_error(&e))?
        };
        if !check_report.healthy() {
            let failures: Vec<String> = check_report
                .findings
                .iter()
                .filter(|f| f.severity == umbel_store::CheckSeverity::Fail)
                .map(|f| format!("{}: {}", f.id, f.message))
                .collect();
            return Err(CommandError::new(
                codes::STORE_CORRUPT,
                format!(
                    "target integrity check failed after move copy: {}",
                    failures.join("; ")
                ),
            )
            .with_suggestion(
                "Target copy was retired and source was thawed; inspect target health before retrying store-move.",
            )
            .with_retryable(false));
        }
        let target_content_digest = if to_backend == EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                let space_dir = workspace.layout().space_state_dir(&space);
                let opts = umbel_store_embedded::StoreOptions {
                    lock_timeout_ms: workspace.config().store.lock_timeout_ms,
                };
                let verifier = crate::store::embedded::build_move_record_verifier(
                    workspace.config().clone(),
                    workspace.root().to_path_buf(),
                );
                umbel_store_embedded::compute_embedded_move_content_digest(
                    &space_dir,
                    space.as_str(),
                    &record.id,
                    &record.to.store_id,
                    &["copying"],
                    opts,
                    Some(workspace.connection_limit().clone()),
                    Some(verifier),
                )
                .map_err(|e| command_error(&e))?
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                return Err(command_error(&StoreError::Unavailable { retryable: false }));
            }
        } else {
            let pg_admin = target_stores.pg_admin.as_ref().ok_or_else(|| {
                command_error(&StoreError::Io(
                    "target PostgreSQL space is missing its admin handle".to_owned(),
                ))
            })?;
            compute_pg_move_content_digest(
                pg_admin.context(),
                PgMoveDigestMode::MoveTarget {
                    expected_move_id: &record.id,
                    expected_store_id: &record.to.store_id,
                    expected_states: &["copying"],
                },
            )
            .map_err(|e| command_error(&e))?
        };
        if target_content_digest != copy.content_digest
            || target_content_digest.as_str() != record.digest
        {
            return Err(CommandError::new(
                codes::STORE_CORRUPT,
                format!(
                    "target content digest {} does not match frozen source snapshot {} / signed move digest {}",
                    target_content_digest.as_str(),
                    copy.content_digest.as_str(),
                    record.digest
                ),
            )
            .with_suggestion(
                "Target copy was retired and source was thawed; verify source stability before retrying store-move.",
            )
            .with_retryable(false));
        }
        let target_aux = channel::export_auxiliary_state(
            workspace,
            &space,
            to_backend,
            &target_stores,
            Some((record.id.as_str(), record.to.store_id.as_str())),
            frozen_ms,
        )
        .map_err(|e| command_error(&e))?;
        if target_aux != copy.aux_state {
            return Err(CommandError::new(
                codes::STORE_CORRUPT,
                "target auxiliary move state (record_kinds / memory erase requests / erasure outbox) disagrees with frozen source".to_owned(),
            )
            .with_suggestion(
                "Target copy was retired and source was thawed; inspect source/target state before retrying store-move.",
            )
            .with_retryable(false));
        }
        let source_idx_digest = channel::compute_lexical_index_digest(source_stores.index.as_ref())
            .map_err(|e| command_error(&e))?;
        let target_idx_digest = if to_backend == EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                let tantivy = target_stores.tantivy.as_ref().ok_or_else(|| {
                    command_error(&StoreError::Io(
                        "target embedded space is missing its TantivyIndex".to_owned(),
                    ))
                })?;
                channel::compute_embedded_lexical_index_digest_for_move(
                    tantivy,
                    &record.id,
                    &record.to.store_id,
                    &["copying"],
                )
                .map_err(|e| command_error(&e))?
            }
            #[cfg(not(feature = "store-embedded"))]
            {
                channel::compute_lexical_index_digest(target_stores.index.as_ref())
                    .map_err(|e| command_error(&e))?
            }
        } else {
            channel::compute_lexical_index_digest(target_stores.index.as_ref())
                .map_err(|e| command_error(&e))?
        };
        if source_idx_digest != target_idx_digest {
            return Err(CommandError::new(
                codes::STORE_CORRUPT,
                format!(
                    "target lexical index digest `{target_idx_digest}` disagrees with frozen source `{source_idx_digest}`"
                ),
            )
            .with_suggestion(
                "Target copy was retired and source was thawed; inspect lexical index state before retrying store-move.",
            )
            .with_retryable(false));
        }
        Ok(copy)
    })();

    let copy = match phase_b {
        Ok(summary) => summary,
        Err(mut orig_err) => {
            match MoveLock::lock_exclusive(workspace.root(), space.as_str(), timeout) {
                Ok(_lock) => {
                    let abort_outcome: Result<Option<recovery::AbortOutcome>, MoveError> = (|| {
                        let abort_now = effective_now_ms(workspace, pg_hub, clock.now())?;
                        let durable = load_verified_move_record(
                            workspace,
                            pg_hub,
                            &space,
                            to_backend,
                            &record.id,
                            &attest_key,
                            &naming_key,
                        )?
                        .or_else(|| Some(record.clone()));
                        if let Some(cur) = durable
                            && matches!(
                                cur.state,
                                MoveState::Copying | MoveState::Verified | MoveState::Aborted
                            )
                        {
                            let outcome = abort_target_and_thaw_source(
                                workspace,
                                pg_hub,
                                &space,
                                &source_backend,
                                to_backend,
                                &record.id,
                                Some(&record.from.store_id),
                                Some(&record.frozen_at),
                                Some(cur),
                                &attest_key,
                                &naming_key,
                                abort_now,
                            )?;
                            return Ok(Some(outcome));
                        }
                        Ok(None)
                    })(
                    );
                    match abort_outcome {
                        Ok(Some(outcome)) if outcome.target_retired() && outcome.source_thawed => {}
                        Ok(Some(outcome)) => {
                            orig_err.suggestion = Some(format!(
                                "Automatic abort/thaw was partial (target_retired={}, source_thawed={}); run `umbel call store-move-abort space={space}` or `workspace-doctor` to finish cleanup.",
                                outcome.target_retired(),
                                outcome.source_thawed,
                            ));
                        }
                        Ok(None) => {
                            orig_err.suggestion = Some(format!(
                                "Move state advanced past copying before automatic abort ran; run `workspace-doctor` or retry to observe the current backend state for space `{space}`."
                            ));
                        }
                        Err(cleanup_err) => {
                            orig_err.suggestion = Some(format!(
                                "Automatic abort/thaw did not complete ({cleanup_err:?}); run `umbel call store-move-abort space={space}` or `workspace-doctor` to finish cleanup."
                            ));
                        }
                    }
                }
                Err(lock_err) => {
                    orig_err.suggestion = Some(format!(
                        "Could not acquire move lock for automatic abort/thaw ({lock_err}); run `umbel call store-move-abort space={space}` or wait for open-time reconciliation."
                    ));
                }
            }
            stores.evict_space(space.as_str());
            return Err(orig_err);
        }
    };

    // -------------------------------------------------------------------------
    // Phase C (exclusive MoveLock): confirm source is still frozen for this move,
    // sample completion clock, CAS `copying -> verified`, and report freeze duration.
    // -------------------------------------------------------------------------
    let (copied_at, freeze_ms) = {
        let _lock = MoveLock::lock_exclusive(workspace.root(), space.as_str(), timeout).map_err(
            |e| {
                command_error(&e).with_suggestion(format!(
                    "Could not acquire move lock to finalize move `{}` for space `{space}`; run `umbel call store-move-abort space={space}` or `workspace-doctor`.",
                    record.id
                ))
            },
        )?;

        record::pause_point("move-before-phase-c");
        let src_after = inspect_backend_move_state(
            workspace,
            pg_hub,
            &space,
            &source_backend,
            &attest_key,
            &naming_key,
        )
        .map_err(|e| move_error_to_command_error(&e, true))?;
        let matching_freeze = src_after
            .frozen
            .as_ref()
            .filter(|f| f.move_id == record.id && f.target_backend == to_backend);
        if let Some(fmark) = matching_freeze {
            // Confirm the source freeze timestamp still agrees with the signed move record
            // before marking `verified` (`#256`) so mid-copy timestamp tampering fails immediately
            // with `STORE_CORRUPT` instead of reporting `verified`.
            ops::verify_freeze_timestamp_matches(&fmark.frozen_at, &record)
                .map_err(|e| move_error_to_command_error(&e, true))?;
        }
        let still_frozen = matching_freeze.is_some();
        if !still_frozen {
            // Source was thawed or moved away before verification could be recorded: abort and
            // retire our prepared target (bounded by `record.to.store_id`) so no orphaned
            // `copying` record blocks future moves. Surface any cleanup error accurately.
            let cleanup_res: Result<Option<recovery::AbortOutcome>, MoveError> = (|| {
                let abort_now = effective_now_ms(workspace, pg_hub, clock.now())?;
                let durable = load_verified_move_record(
                    workspace,
                    pg_hub,
                    &space,
                    to_backend,
                    &record.id,
                    &attest_key,
                    &naming_key,
                )?
                .or_else(|| Some(record.clone()));
                if let Some(cur) = durable
                    && matches!(cur.state, MoveState::Copying | MoveState::Aborted)
                {
                    let outcome = abort_target_and_thaw_source(
                        workspace,
                        pg_hub,
                        &space,
                        &source_backend,
                        to_backend,
                        &record.id,
                        Some(&record.from.store_id),
                        Some(&record.frozen_at),
                        Some(cur),
                        &attest_key,
                        &naming_key,
                        abort_now,
                    )?;
                    return Ok(Some(outcome));
                }
                Ok(None)
            })();
            stores.evict_space(space.as_str());
            let mut err = CommandError::new(
                codes::SPACE_BACKEND_UNSYNCED,
                format!(
                    "space `{space}` was thawed or aborted before move `{}` could be marked verified",
                    record.id
                ),
            )
            .with_retryable(false);
            match cleanup_res {
                Ok(Some(outcome)) if outcome.target_retired() => {
                    err = err.with_suggestion(
                        "Target copy was aborted and retired; retry `store-move` when no concurrent abort is running.",
                    );
                }
                Ok(Some(outcome)) => {
                    err = err.with_suggestion(format!(
                        "Orphan target cleanup after concurrent thaw finished with target_retired={}, source_thawed={}; run `umbel call store-move-abort space={space}` or `workspace-doctor` if needed.",
                        outcome.target_retired(),
                        outcome.source_thawed,
                    ));
                }
                Ok(None) => {
                    err = err.with_suggestion(
                        "Target copy was no longer active; retry `store-move` when no concurrent abort is running.",
                    );
                }
                Err(cleanup_err) => {
                    err = err.with_suggestion(format!(
                        "Orphan target cleanup did not complete ({cleanup_err:?}); run `umbel call store-move-abort space={space}` or `workspace-doctor` once connectivity returns."
                    ));
                }
            }
            return Err(err);
        }

        // Atomically re-authenticate the locked target move record, sample the authoritative clock
        // AFTER acquiring target transition locks (`RotationLease` + `FOR UPDATE` on PG /
        // `move.lock` + `BEGIN IMMEDIATE` on embedded), check `max_freeze_minutes`, and stamp
        // `copiedAt` + `Verified` (`#269`) so a lock wait crossing the freeze deadline cancels and
        // auto-aborts instead of committing `verified` with a pre-lock timestamp.
        record::pause_point_ws(workspace.root(), "move-before-verify-cas");
        let verified_ms = match persist_verified_move_record_cas(
            workspace,
            pg_hub,
            &space,
            to_backend,
            &mut record,
            &attest_key,
            &naming_key,
            stores.host_now_fn(),
        ) {
            Ok(SwitchCasOutcome::Switched(now_ms)) => now_ms,
            Ok(SwitchCasOutcome::FreezeExpired(expired_ms)) => {
                let cleanup_res = abort_target_and_thaw_source(
                    workspace,
                    pg_hub,
                    &space,
                    &source_backend,
                    to_backend,
                    &record.id,
                    Some(&record.from.store_id),
                    Some(&record.frozen_at),
                    Some(record.clone()),
                    &attest_key,
                    &naming_key,
                    expired_ms,
                );
                stores.evict_space(space.as_str());
                let (msg_suffix, suggestion) = match cleanup_res {
                    Ok(outcome) if outcome.target_retired() && outcome.source_thawed => (
                        "and was aborted".to_owned(),
                        "Target copy was aborted and source was thawed; raise `store.max_freeze_minutes` or reduce copy time before retrying `store-move`.".to_owned(),
                    ),
                    Ok(outcome) => (
                        "and automatic cleanup was partial".to_owned(),
                        format!(
                            "Automatic abort/thaw after freeze expiry was partial (target_retired={}, source_thawed={}); run `umbel call store-move-abort space={space}` or `workspace-doctor`.",
                            outcome.target_retired(),
                            outcome.source_thawed,
                        ),
                    ),
                    Err(cleanup_err) => (
                        "and automatic abort/thaw did not complete".to_owned(),
                        format!(
                            "Automatic abort/thaw after freeze expiry did not complete ({cleanup_err:?}); run `umbel call store-move-abort space={space}` or `workspace-doctor`."
                        ),
                    ),
                };
                let err = CommandError::new(
                    codes::SPACE_BACKEND_UNSYNCED,
                    format!(
                        "space `{space}` move `{}` exceeded max_freeze_minutes ({}) before verification could be recorded {msg_suffix}",
                        record.id,
                        workspace.config().backends.max_freeze_minutes
                    ),
                )
                .with_suggestion(suggestion)
                .with_retryable(false);
                return Err(err);
            }
            Err(cas_err) => {
                // Re-read the durable target move record before deciding cleanup:
                // - `Copying | Aborted`: abort and retire target, then thaw source so a subsequent
                //   `store-move` does not fail on a left-behind frozen source / `copying` target.
                // - `Verified | Switched | Retired` or indeterminate (`None` / `Err`): preserve the
                //   freeze (do NOT thaw) and point the operator to recovery commands.
                let mut cmd_err = move_error_to_command_error(&cas_err, true);
                match load_verified_move_record(
                    workspace,
                    pg_hub,
                    &space,
                    to_backend,
                    &record.id,
                    &attest_key,
                    &naming_key,
                ) {
                    Ok(Some(cur))
                        if matches!(cur.state, MoveState::Copying | MoveState::Aborted) =>
                    {
                        let cleanup_res = effective_now_ms(workspace, pg_hub, clock.now())
                            .and_then(|abort_now| {
                                abort_target_and_thaw_source(
                                    workspace,
                                    pg_hub,
                                    &space,
                                    &source_backend,
                                    to_backend,
                                    &record.id,
                                    Some(&record.from.store_id),
                                    Some(&record.frozen_at),
                                    Some(cur),
                                    &attest_key,
                                    &naming_key,
                                    abort_now,
                                )
                            });
                        stores.evict_space(space.as_str());
                        match cleanup_res {
                            Ok(outcome) if outcome.target_retired() && outcome.source_thawed => {
                                cmd_err.suggestion = Some(
                                    "Target copy was aborted and source was thawed; retry `store-move` once the transient condition clears.".to_owned(),
                                );
                            }
                            Ok(outcome) => {
                                cmd_err.suggestion = Some(format!(
                                    "Target abort/source thaw after verify-CAS failure was partial (target_retired={}, source_thawed={}); run `umbel call store-move-abort space={space}` or `workspace-doctor`.",
                                    outcome.target_retired(),
                                    outcome.source_thawed,
                                ));
                            }
                            Err(cleanup_err @ MoveError::Moved { .. }) => {
                                return Err(move_error_to_command_error(&cleanup_err, true));
                            }
                            Err(cleanup_err) => {
                                cmd_err.suggestion = Some(format!(
                                    "Target abort/source thaw after verify-CAS failure did not complete ({cleanup_err:?}); source remains frozen. Run `umbel call store-move-abort space={space}` or `workspace-doctor`."
                                ));
                            }
                        }
                    }
                    Ok(Some(cur)) => {
                        stores.evict_space(space.as_str());
                        cmd_err.suggestion = Some(format!(
                            "Target `{to_backend}` is already in state `{}`; source remains frozen. Run `umbel call store-move-abort space={space}` or `workspace-doctor`.",
                            cur.state.as_str(),
                        ));
                    }
                    Ok(None) | Err(_) => {
                        stores.evict_space(space.as_str());
                        cmd_err.suggestion = Some(format!(
                            "Target `{to_backend}` verify-CAS outcome could not be confirmed; source remains frozen. Run `umbel call store-move-abort space={space}` or `workspace-doctor` once connectivity returns."
                        ));
                    }
                }
                return Err(cmd_err);
            }
        };
        let copied_at = format_utc_millis(verified_ms);
        let freeze_ms = verified_ms.saturating_sub(frozen_ms).max(0);
        crash_point("move-after-verified");

        stores.evict_space(space.as_str());
        (copied_at, freeze_ms)
    };

    Ok(json!({
        "moveId": record.id,
        "space": record.space,
        "from": {
            "backend": record.from.backend,
            "storeId": record.from.store_id,
        },
        "to": {
            "backend": record.to.backend,
            "storeId": record.to.store_id,
        },
        "state": record.state.as_str(),
        "digest": record.digest,
        "heads": {
            "documents": copy.heads.documents,
            "memory": copy.heads.memory,
        },
        "itemsCopied": copy.items_copied,
        "indexCopiedRev": copy.index_copied_rev,
        "graphCopiedRev": copy.graph_copied_rev,
        "frozenAt": record.frozen_at,
        "copiedAt": copied_at,
        "freezeMs": freeze_ms,
        "nextStep": format!(
            "Update `spaces.{}.backend = \"{}\"` in umbel.toml; the next open will switch to `{}` and retire `{}`.",
            space, to_backend, to_backend, source_backend
        ),
    }))
}

/// Execute `store-move-abort` for `space` before switch (CLI-only, operator-only; section 6.3).
#[cfg(feature = "store-postgres")]
pub(crate) fn run_store_move_abort(
    workspace: &Workspace,
    stores: &Hub,
    space: SpaceId,
    host_now_ms: i64,
) -> Result<Value, CommandError> {
    let source_backend = workspace.config().backends.backend_of(&space).to_owned();
    let pg_hub = stores.pg_hub();

    let (keyring, _, _) = pg_hub
        .keyring()
        .map_err(|e| command_error(&map_keyring_unavailable(e)))?;
    let naming_key = keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(|e| command_error(&map_keyring_unavailable(e)))?;
    let attest_key = keyring
        .load_long_lived_key(ATTEST_KEY)
        .map_err(|e| command_error(&map_keyring_unavailable(e)))?;

    let timeout = Duration::from_millis(workspace.config().store.lock_timeout_ms);
    let _lock = MoveLock::lock_exclusive(workspace.root(), space.as_str(), timeout)
        .map_err(|e| command_error(&e))?;

    let src_state = inspect_backend_move_state(
        workspace,
        pg_hub,
        &space,
        &source_backend,
        &attest_key,
        &naming_key,
    )
    .map_err(|e| move_error_to_command_error(&e, true))?;
    if let Some(rmark) = src_state.retired {
        if !rmark.completed {
            match ops::resume_retire_on_backend(workspace, pg_hub, &space, &source_backend) {
                // As on open, contention during cleanup does not change the durable decision.
                Ok(_) => stores.evict_space(space.as_str()),
                Err(MoveError::Store(StoreError::Busy)) => {}
                Err(err) => return Err(move_error_to_command_error(&err, true)),
            }
        }
        let move_id = Some(rmark.move_id);
        let err = if src_state.retired_aborted {
            MoveError::Unsynced {
                move_id,
                reason: "move was aborted".to_owned(),
            }
        } else {
            MoveError::Moved {
                to: rmark.target_backend,
                move_id,
            }
        };
        return Err(move_error_to_command_error(&err, true));
    }
    let Some(fmark) = src_state.frozen else {
        // If no freeze remains on the source, still recover any authenticated orphaned `copying`
        // target left behind by a failed Phase C cleanup so `store-move-abort` always provides
        // a clean recovery path.
        if let Some((orphan_backend, orphan_rec)) = recovery::find_orphaned_copying_target(
            workspace,
            pg_hub,
            &space,
            &source_backend,
            &attest_key,
            &naming_key,
        )
        .map_err(|e| move_error_to_command_error(&e, true))?
        {
            let now_ms = effective_now_ms(workspace, pg_hub, host_now_ms)
                .map_err(|e| move_error_to_command_error(&e, true))?;
            let orphan_id = orphan_rec.id.clone();
            let orphan_src_sid = orphan_rec.from.store_id.clone();
            let orphan_frozen_at = orphan_rec.frozen_at.clone();
            let outcome = abort_target_and_thaw_source(
                workspace,
                pg_hub,
                &space,
                &source_backend,
                &orphan_backend,
                &orphan_id,
                Some(&orphan_src_sid),
                Some(&orphan_frozen_at),
                Some(orphan_rec),
                &attest_key,
                &naming_key,
                now_ms,
            )
            .map_err(|e| move_error_to_command_error(&e, true))?;
            stores.evict_space(space.as_str());
            return Ok(json!({
                "moveId": orphan_id,
                "space": space.as_str(),
                "from": source_backend,
                "to": orphan_backend,
                "state": MoveState::Aborted.as_str(),
                "targetRetired": outcome.target_retired(),
                "sourceThawed": outcome.source_thawed,
            }));
        }
        return Err(validation_error(
            format!("space `{space}` is not frozen for a move"),
            "store-move-abort only applies to a frozen space or an orphaned copying target whose move has not switched.",
        ));
    };

    let now_ms = effective_now_ms(workspace, pg_hub, host_now_ms)
        .map_err(|e| move_error_to_command_error(&e, true))?;

    let target_backend = fmark.target_backend.clone();
    let target_rec = load_verified_move_record(
        workspace,
        pg_hub,
        &space,
        &target_backend,
        &fmark.move_id,
        &attest_key,
        &naming_key,
    )
    .map_err(|e| move_error_to_command_error(&e, true))?;

    if let Some(mut rec) = target_rec.clone()
        && matches!(rec.state, MoveState::Switched | MoveState::Retired)
    {
        // Already switched: verify BOTH live target identity AND live source identity match the
        // signed record before retiring the source, then answer SPACE_MOVED.
        recovery::verify_live_switched_target(
            workspace,
            pg_hub,
            &space,
            &target_backend,
            &rec,
            &attest_key,
            &naming_key,
        )
        .map_err(|e| move_error_to_command_error(&e, true))?;
        if src_state.store_id.as_deref() != Some(rec.from.store_id.as_str()) {
            return Err(move_error_to_command_error(
                &MoveError::Corrupt {
                    reason: format!(
                        "move `{}` source storeId `{}` disagrees with live source `{:?}`",
                        rec.id, rec.from.store_id, src_state.store_id
                    ),
                },
                true,
            ));
        }
        let rmark = RetiredMark {
            move_id: fmark.move_id.clone(),
            target_backend: target_backend.clone(),
            retired_at: format_utc_millis(now_ms),
            completed: false,
        };
        retire_backend_for_move(
            workspace,
            pg_hub,
            &space,
            &source_backend,
            rmark,
            Some(&rec.from.store_id),
            false,
            Some(&rec),
        )
        .map_err(|e| move_error_to_command_error(&e, true))?;
        reconcile::complete_target_retired_cas(
            workspace,
            pg_hub,
            &space,
            &target_backend,
            &mut rec,
            &attest_key,
            &naming_key,
            now_ms,
            "store-move-abort",
        );
        stores.evict_space(space.as_str());
        return Err(move_error_to_command_error(
            &MoveError::Moved {
                to: target_backend,
                move_id: Some(fmark.move_id),
            },
            true,
        ));
    }

    let outcome = abort_target_and_thaw_source(
        workspace,
        pg_hub,
        &space,
        &source_backend,
        &target_backend,
        &fmark.move_id,
        src_state.store_id.as_deref(),
        Some(&fmark.frozen_at),
        target_rec,
        &attest_key,
        &naming_key,
        now_ms,
    )
    .map_err(|e| move_error_to_command_error(&e, true))?;

    stores.evict_space(space.as_str());

    Ok(json!({
        "moveId": fmark.move_id,
        "space": space.as_str(),
        "from": source_backend,
        "to": target_backend,
        "state": "aborted",
        "abortedAt": format_utc_millis(now_ms),
        "targetRetired": outcome.target_retired(),
        "sourceThawed": outcome.source_thawed,
    }))
}

#[cfg(feature = "store-postgres")]
fn ensure_target_pg_schema(
    workspace: &Workspace,
    pg_hub: &crate::backends::postgres::PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
    naming_key: &Zeroizing<[u8; 32]>,
) -> Result<(), CommandError> {
    let pool = pg_hub.pool_for(backend_id).map_err(|e| command_error(&e))?;
    let schema = SchemaName::for_space(naming_key, space.as_str());
    let exists = space_schema_exists(&pool, &schema).map_err(|e| command_error(&e))?;
    if !exists {
        let backend =
            find_backend(workspace.config(), backend_id).map_err(|e| command_error(&e))?;
        let admin = connect_backend_admin(workspace.config(), workspace.root(), backend)
            .map_err(|e| {
                CommandError::new(
                    codes::STORE_UNAVAILABLE,
                    format!(
                        "target backend `{backend_id}` does not have a schema for space `{space}` yet, and admin credentials failed: {e}"
                    ),
                )
                .with_suggestion(format!(
                    "Configure admin_user on [backends.{backend_id}] or run `umbel call store-init backend={backend_id}`."
                ))
                .with_retryable(false)
            })?;
        let mut raw_id = [0u8; 16];
        umbel_store_postgres::fill_random(&mut raw_id).map_err(|e| command_error(&e))?;
        let store_id = umbel_store_postgres::encode_hex(&raw_id);
        migrate_space(&admin, &schema, &backend.connection.user, &store_id)
            .map_err(|e| command_error(&e))?;
    }
    register_space(&pool, Zeroizing::new(**naming_key), space.as_str(), &schema)
        .map_err(|e| command_error(&e))?;
    Ok(())
}

#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn prepare_target_backend(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &crate::backends::postgres::PgBackendHub,
    space: &SpaceId,
    to_backend: &str,
    record: &mut MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    now_ms: i64,
) -> Result<String, CommandError> {
    let move_id = record.id.clone();
    if to_backend == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let space_dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            return umbel_store_embedded::prepare_embedded_move_target_with(
                &space_dir,
                space.as_str(),
                &move_id,
                opts,
                Some(workspace.connection_limit()),
                Some(&verifier),
                |store_id| {
                    record.to.store_id = store_id.to_owned();
                    let _ = record.sign(attest_key)?;
                    let bytes = record.to_signed_json_bytes()?;
                    String::from_utf8(bytes)
                        .map_err(|e| StoreError::Corrupt(format!("move record utf8: {e}")))
                },
            )
            .map_err(|e| command_error(&e));
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            return Err(command_error(&StoreError::Unavailable { retryable: false }));
        }
    }

    let (ctx, _) = pg_hub
        .context_for_backend(space, to_backend)
        .map_err(|e| command_error(&e))?;
    let sl = space_lookup_bytes(naming_key, space.as_str());
    prepare_pg_move_target(&ctx, Zeroizing::new(**naming_key), &move_id, |store_id| {
        record.to.store_id = store_id.to_owned();
        let raw_mac = record.sign(attest_key)?;
        record.to_pg_row(sl, raw_mac, now_ms)
    })
    .map_err(|e| command_error(&e))
}

#[cfg(feature = "store-postgres")]
fn open_stores_on_backend(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    stores: &Hub,
    space: &SpaceId,
    backend_id: &str,
    expected_store_id: Option<&str>,
) -> Result<std::sync::Arc<SpaceStores>, CommandError> {
    if backend_id == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let _ = (workspace, expected_store_id);
            stores
                .open_embedded_space_direct(space.as_str())
                .map_err(|e| command_error(&e))
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = expected_store_id;
            Err(command_error(&StoreError::Unavailable { retryable: false }))
        }
    } else {
        stores
            .pg_hub()
            .open_space_on_backend_checked(space, backend_id, false, expected_store_id)
            .map_err(|e| command_error(&e))
    }
}

#[cfg(feature = "store-postgres")]
fn open_stores_on_backend_for_move(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    stores: &Hub,
    space: &SpaceId,
    backend_id: &str,
    move_id: &str,
    expected_store_id: &str,
) -> Result<std::sync::Arc<SpaceStores>, CommandError> {
    if backend_id == EMBEDDED_BACKEND {
        open_stores_on_backend(workspace, stores, space, backend_id, None)
    } else {
        stores
            .pg_hub()
            .open_space_on_backend_for_move(space, backend_id, move_id, expected_store_id)
            .map_err(|e| command_error(&e))
    }
}

/// Validate source and target backend endpoints before taking locks, certifying, provisioning, or
/// freezing anything (rejecting same-backend moves, `--to embedded` under `instances = "shared"`,
/// and `embedded` source/target in PostgreSQL-only builds without `store-embedded`).
#[cfg(feature = "store-postgres")]
fn validate_move_endpoints(
    workspace: &Workspace,
    space: &SpaceId,
    source_backend: &str,
    to_backend: &str,
    embedded_enabled: bool,
) -> Result<(), CommandError> {
    if to_backend == source_backend {
        return Err(validation_error(
            format!("space `{space}` is already on backend `{to_backend}`"),
            "Pass a different target backend id (`embedded` or a declared [backends.<id>]).",
        ));
    }
    if !embedded_enabled && (source_backend == EMBEDDED_BACKEND || to_backend == EMBEDDED_BACKEND) {
        return Err(validation_error(
            format!(
                "cannot move space `{space}` between `{source_backend}` and `{to_backend}`: this binary was built without `store-embedded`"
            ),
            "Use a binary built with the `store-embedded` feature to move to or from `embedded`, or target a declared PostgreSQL [backends.<id>].",
        ));
    }
    if to_backend == EMBEDDED_BACKEND {
        if workspace.config().backends.instances == Instances::Shared {
            return Err(validation_error(
                format!(
                    "cannot move space `{space}` to `embedded` under deployment.instances = \"shared\""
                ),
                "Shared deployments require PostgreSQL backends for every space (D145); target a declared PostgreSQL [backends.<id>] instead.",
            ));
        }
    } else {
        let _ = find_backend(workspace.config(), to_backend).map_err(|e| {
            validation_error(
                e.to_string(),
                "Declare [backends.<id>] in umbel.toml or pass `embedded`.",
            )
        })?;
    }
    Ok(())
}

#[cfg(all(test, feature = "store-postgres"))]
mod tests {
    use super::*;

    #[test]
    fn pg_only_build_refuses_embedded_move_endpoints_before_locking() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("umbel.toml"),
            r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]
backend = "pg1"

[backends.pg1]
kind = "postgres"
host = "127.0.0.1"
port = 1
database = "umbel"
user = "umbel_rt"
password_file = "dummy.pw"

[backends.pg2]
kind = "postgres"
host = "127.0.0.1"
port = 2
database = "umbel"
user = "umbel_rt"
password_file = "dummy.pw"

[keyring]
kind = "files"
"#,
        )
        .expect("write umbel.toml");
        let workspace = Workspace::open(dir.path()).expect("open workspace");
        let space = SpaceId::parse("main").expect("space id");

        let to_emb = validate_move_endpoints(&workspace, &space, "pg1", EMBEDDED_BACKEND, false);
        assert!(to_emb.is_err(), "PG-only build must reject --to embedded");
        assert_eq!(to_emb.unwrap_err().code, afd::error_codes::VALIDATION_ERROR);

        let from_emb = validate_move_endpoints(&workspace, &space, EMBEDDED_BACKEND, "pg1", false);
        assert!(
            from_emb.is_err(),
            "PG-only build must reject embedded source"
        );
        assert_eq!(
            from_emb.unwrap_err().code,
            afd::error_codes::VALIDATION_ERROR
        );

        let pg_to_pg = validate_move_endpoints(&workspace, &space, "pg1", "pg2", false);
        assert!(
            pg_to_pg.is_ok(),
            "PG-only build must allow pg1 -> pg2: {pg_to_pg:?}"
        );
    }
}
