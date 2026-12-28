//! Open-time move reconciliation and crash-table enforcement (phase 6 specification, section 6.3).
//!
//! Serializes mutating transitions with `store-move`, `store-move-abort`, and `spaces.moves`
//! through `<workspace>/state/locks/move-<space>.lock`, while allowing read-only inspection of
//! clean spaces and actively-copying frozen sources without blocking on the exclusive move lock.

#[cfg(feature = "store-postgres")]
use std::collections::BTreeMap;
#[cfg(feature = "store-postgres")]
use std::sync::Mutex;
#[cfg(feature = "store-postgres")]
use std::time::Duration;

#[cfg(any(test, feature = "store-embedded", feature = "store-postgres"))]
use umbel_store::StoreError;
#[cfg(feature = "store-postgres")]
use umbel_store::{FreezeMark, RetiredMark};

#[cfg(feature = "store-postgres")]
use umbel_store_postgres::{ATTEST_KEY, NAMING_KEY, SchemaName, inspect_pg_head_fast};
#[cfg(feature = "store-postgres")]
use zeroize::Zeroizing;

#[cfg(any(test, feature = "store-embedded", feature = "store-postgres"))]
pub(crate) use super::errors::move_error_to_store_error;
pub(crate) use super::errors::{MoveError, move_error_to_command_error};
#[cfg(feature = "store-embedded")]
use super::ops::path_exists_checked;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
use super::ops::store_err_to_move_err;
#[cfg(feature = "store-postgres")]
use super::ops::{
    BackendMoveInspection, SwitchCasOutcome, effective_now_ms, inspect_backend_move_state,
    load_verified_move_record, map_backend_connect_err, map_keyring_move_err,
    persist_move_record_cas, persist_switch_move_record_cas, resume_retire_on_backend,
    retire_backend_for_move, thaw_backend_for_move, verify_backend_before_switch,
    verify_freeze_timestamp_matches, verify_live_switched_embedded_target,
    verify_target_move_record_matches_space,
};
#[cfg(feature = "store-embedded")]
use super::record::parse_move_bound_store_id;
#[cfg(feature = "store-postgres")]
use super::record::{MoveLock, MoveRecord, MoveState, crash_point, format_utc_millis};
use crate::backends::has_backend_config;
#[cfg(feature = "store-postgres")]
use crate::backends::postgres::PgBackendHub;
#[cfg(feature = "store-postgres")]
use crate::workspace::EMBEDDED_BACKEND;
use crate::workspace::{SpaceId, Workspace};

/// Per-process cache of spaces already reconciled as clean and non-empty on their configured
/// backend, avoiding repeated keyring loads, `umbel_meta.moves` reads, and cross-backend scans on
/// every command call while still detecting out-of-process freezes, retirements, and re-provisioning.
#[derive(Default)]
pub(crate) struct CleanMoveCache {
    #[cfg(feature = "store-postgres")]
    entries: Mutex<BTreeMap<String, CachedCleanSpace>>,
}

#[cfg(all(feature = "store-postgres", not(feature = "store-embedded")))]
pub(crate) use super::recovery::local_embedded_space_has_files;
#[cfg(feature = "store-postgres")]
pub(crate) use super::recovery::{
    EmptyTargetScan, abort_target_and_thaw_source, is_freeze_expired,
    scan_other_backends_for_empty_target, try_abort_expired_target_freeze,
};

#[cfg(feature = "store-postgres")]
#[derive(Debug, Clone)]
struct CachedCleanSpace {
    backend: String,
    store_id: String,
    pg_schema: Option<SchemaName>,
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    raw_embedded_record: Option<String>,
    raw_pg_bound_record: Option<super::ops::RawPgBoundRecord>,
}

impl CleanMoveCache {
    #[cfg(feature = "store-postgres")]
    pub(crate) fn evict(&self, space: &str) {
        if let Ok(mut map) = self.entries.lock() {
            map.remove(space);
        }
    }

    #[cfg(feature = "store-postgres")]
    fn get(&self, space: &str) -> Option<CachedCleanSpace> {
        self.entries
            .lock()
            .ok()
            .and_then(|map| map.get(space).cloned())
    }

    #[cfg(feature = "store-postgres")]
    fn record(&self, space: &str, entry: CachedCleanSpace) {
        if let Ok(mut map) = self.entries.lock() {
            map.insert(space.to_owned(), entry);
        }
    }
}

/// Open-time move reconciliation for `space` (section 6.3 crash-and-revert table).
pub(crate) fn reconcile_space_on_open(
    workspace: &Workspace,
    #[cfg(feature = "store-postgres")] pg_hub: &PgBackendHub,
    clean_cache: &CleanMoveCache,
    space: &SpaceId,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
) -> Result<Option<String>, MoveError> {
    reconcile_space_inner(
        workspace,
        #[cfg(feature = "store-postgres")]
        pg_hub,
        clean_cache,
        space,
        host_now,
        true,
    )
}

/// Backup-safe move reconciliation for `workspace-backup`: completes non-transitioning work
/// (`switched -> retired`) but refuses transitioning states (`copying`, `verified`, `aborted`,
/// `retiring`) with `StoreError::Busy` under the reconciliation lock so backup can never switch a
/// `verified` target or roll forward an in-flight transition (D240).
#[cfg(feature = "store-embedded")]
pub(crate) fn reconcile_space_for_backup(
    workspace: &Workspace,
    #[cfg(feature = "store-postgres")] pg_hub: &PgBackendHub,
    clean_cache: &CleanMoveCache,
    space: &SpaceId,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
) -> Result<Option<String>, MoveError> {
    reconcile_space_inner(
        workspace,
        #[cfg(feature = "store-postgres")]
        pg_hub,
        clean_cache,
        space,
        host_now,
        false,
    )
}

fn reconcile_space_inner(
    workspace: &Workspace,
    #[cfg(feature = "store-postgres")] pg_hub: &PgBackendHub,
    clean_cache: &CleanMoveCache,
    space: &SpaceId,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
    allow_transition: bool,
) -> Result<Option<String>, MoveError> {
    if !has_backend_config(workspace.config()) {
        return reconcile_embedded_without_backends(workspace, space, allow_transition);
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = (clean_cache, host_now);
        let configured = workspace.config().backends.backend_of(space);
        if configured != crate::workspace::EMBEDDED_BACKEND {
            return Err(MoveError::TargetUnavailable {
                backend: configured.to_owned(),
                reason: "this binary was built without `store-postgres`".to_owned(),
            });
        }
        reconcile_embedded_without_backends(workspace, space, allow_transition)
    }
    #[cfg(feature = "store-postgres")]
    {
        reconcile_with_backends(
            workspace,
            pg_hub,
            clean_cache,
            space,
            host_now,
            allow_transition,
        )
    }
}

fn reconcile_embedded_without_backends(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] space: &SpaceId,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] allow_transition: bool,
) -> Result<Option<String>, MoveError> {
    #[cfg(feature = "store-embedded")]
    {
        let space_dir = workspace.layout().space_state_dir(space);
        let opts = umbel_store_embedded::StoreOptions {
            lock_timeout_ms: workspace.config().store.lock_timeout_ms,
        };
        let has_peers = !workspace.config().backends.backends.is_empty();
        if !has_peers
            && !path_exists_checked(&space_dir.join("move.json"))?
            && !path_exists_checked(&space_dir.join("moved.json"))?
            && !path_exists_checked(&space_dir.join("frozen.json"))?
            && !path_exists_checked(&space_dir.join("store/store.sqlite3"))?
            && !path_exists_checked(&space_dir.join("store/memory.sqlite3"))?
        {
            return Ok(None);
        }
        let st = umbel_store_embedded::inspect_embedded_move_state_with_limit(
            &space_dir,
            opts,
            Some(workspace.connection_limit()),
        )
        .map_err(store_err_to_move_err)?;
        if let Some(mark) = st.retired {
            if st.move_record_json.is_some() {
                return Err(MoveError::TargetUnavailable {
                    backend: crate::workspace::EMBEDDED_BACKEND.to_owned(),
                    reason: "embedded space carries a signed retirement moveRecord that cannot be verified without backend keyring configuration".to_owned(),
                });
            }
            if !mark.completed {
                if !allow_transition {
                    return Err(MoveError::Store(StoreError::Busy));
                }
                match umbel_store_embedded::resume_embedded_retire(
                    &space_dir,
                    space.as_str(),
                    opts,
                    Some(workspace.connection_limit()),
                    None,
                ) {
                    Ok(_) | Err(StoreError::Busy) => {}
                    Err(err) => return Err(store_err_to_move_err(err)),
                }
            }
            if st.retired_aborted {
                return Err(MoveError::Unsynced {
                    move_id: Some(mark.move_id),
                    reason: "move was aborted".to_owned(),
                });
            }
            return Err(MoveError::Moved {
                to: mark.target_backend,
                move_id: Some(mark.move_id),
            });
        }
        if let Some(fmark) = st.frozen {
            return Err(MoveError::TargetUnavailable {
                backend: fmark.target_backend,
                reason: "target backend decision cannot be verified without PostgreSQL backend configuration".to_owned(),
            });
        }
        if st.move_record_json.is_some()
            || st
                .store_id
                .as_deref()
                .and_then(parse_move_bound_store_id)
                .is_some()
        {
            return Err(MoveError::TargetUnavailable {
                backend: crate::workspace::EMBEDDED_BACKEND.to_owned(),
                reason: "embedded space carries a move record that cannot be verified without backend keyring configuration".to_owned(),
            });
        }
        // An empty local space cannot establish that a declared peer has no live copy.
        if has_peers && st.empty {
            return Err(MoveError::TargetUnavailable {
                backend: crate::workspace::EMBEDDED_BACKEND.to_owned(),
                reason: "cannot check other backends without `store-postgres`".to_owned(),
            });
        }
        Ok(st.store_id)
    }
    #[cfg(not(feature = "store-embedded"))]
    {
        Ok(None)
    }
}

#[cfg(feature = "store-postgres")]
fn reconcile_with_backends(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    clean_cache: &CleanMoveCache,
    space: &SpaceId,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
    allow_transition: bool,
) -> Result<Option<String>, MoveError> {
    let configured = workspace.config().backends.backend_of(space);

    // Fast path for a non-empty space already verified clean in this process: verify that no
    // out-of-process freeze, retirement, re-provisioning (`store_id` change), OR bound move record
    // mutation/deletion occurred.
    if let Some(cached) = clean_cache.get(space.as_str())
        && cached.backend == configured
    {
        if configured == EMBEDDED_BACKEND {
            #[cfg(feature = "store-embedded")]
            {
                let dir = workspace.layout().space_state_dir(space);
                let opts = umbel_store_embedded::StoreOptions {
                    lock_timeout_ms: workspace.config().store.lock_timeout_ms,
                };
                if let Ok(probe) = umbel_store_embedded::read_embedded_fast_probe_with_limit(
                    &dir,
                    opts,
                    Some(workspace.connection_limit()),
                ) && !probe.frozen
                    && !probe.retired
                    && probe.doc_store_id.as_deref() == Some(cached.store_id.as_str())
                    && probe.move_record_json == cached.raw_embedded_record
                {
                    return Ok(Some(cached.store_id));
                }
            }
            clean_cache.evict(space.as_str());
        } else if let Some(schema) = &cached.pg_schema {
            if let Ok(pool) = pg_hub.pool_for(configured)
                && let Ok(Some((head, bound))) = inspect_pg_head_fast(&pool, schema)
                && head.store_id == cached.store_id
                && head.frozen_move_id.is_none()
                && head.retired_move_id.is_none()
                && bound.map(|b| (b.record_json, b.state, b.mac, b.space_lookup))
                    == cached.raw_pg_bound_record
            {
                return Ok(Some(cached.store_id));
            }
            clean_cache.evict(space.as_str());
        }
    }

    // For an embedded space, inspect local evidence BEFORE opening any keyring so declaring an
    // unused PostgreSQL backend without a keyring never disables an existing clean embedded space.
    #[cfg(feature = "store-embedded")]
    if configured == EMBEDDED_BACKEND {
        let dir = workspace.layout().space_state_dir(space);
        let opts = umbel_store_embedded::StoreOptions {
            lock_timeout_ms: workspace.config().store.lock_timeout_ms,
        };
        let local = umbel_store_embedded::inspect_embedded_move_state_with_limit(
            &dir,
            opts,
            Some(workspace.connection_limit()),
        )
        .map_err(store_err_to_move_err)?;
        if (!local.empty || workspace.config().backends.keyring.is_none())
            && local.frozen.is_none()
            && local.retired.is_none()
            && local.move_record_json.is_none()
            && local
                .store_id
                .as_deref()
                .and_then(parse_move_bound_store_id)
                .is_none()
        {
            if !local.empty
                && let Some(sid) = &local.store_id
            {
                clean_cache.record(
                    space.as_str(),
                    CachedCleanSpace {
                        backend: configured.to_owned(),
                        store_id: sid.clone(),
                        pg_schema: None,
                        raw_embedded_record: None,
                        raw_pg_bound_record: None,
                    },
                );
            }
            return Ok(local.store_id);
        }
    }

    let (keyring, _, _) = pg_hub.keyring().map_err(|err| match err {
        StoreError::Unavailable { .. } => MoveError::KeyringUnavailable {
            reason: err.to_string(),
        },
        other => MoveError::Store(other),
    })?;
    let naming_key = keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(map_keyring_move_err)?;
    let attest_key = keyring
        .load_long_lived_key(ATTEST_KEY)
        .map_err(map_keyring_move_err)?;

    // Unlocked read-only fast peek:
    // 1. Clean non-empty space (or completed-retired move target): cache and return immediately.
    // 2. Clean empty space: verify no other backend is frozen targeting it (failing closed if any
    //    candidate is unreachable).
    // 3. Frozen source during active copy/verify (within `max_freeze_minutes`, target not switched
    //    or retired): allow reads and let writes fail `SPACE_MOVING` immediately WITHOUT waiting
    //    on the exclusive move lock.
    let peek = inspect_backend_move_state(
        workspace,
        pg_hub,
        space,
        configured,
        &attest_key,
        &naming_key,
    )?;

    if peek.retired.is_none() && peek.frozen.is_none() {
        match &peek.latest_move {
            Some(rec) if rec.state == MoveState::Retired => {
                verify_target_move_record_matches_space(
                    space,
                    configured,
                    peek.store_id.as_deref(),
                    rec,
                )?;
                record_clean_cache(clean_cache, space, configured, &peek, &naming_key);
                return Ok(peek.store_id);
            }
            None if !peek.empty => {
                record_clean_cache(clean_cache, space, configured, &peek, &naming_key);
                return Ok(peek.store_id);
            }
            None => match scan_other_backends_for_empty_target(
                workspace,
                pg_hub,
                space,
                configured,
                &attest_key,
                &naming_key,
            )? {
                EmptyTargetScan::None => return Ok(peek.store_id),
                EmptyTargetScan::AuthoritativeElsewhere {
                    move_id, reason, ..
                } => return Err(MoveError::Unsynced { move_id, reason }),
                EmptyTargetScan::Indeterminate { backend, reason } => {
                    return Err(MoveError::TargetUnavailable { backend, reason });
                }
                EmptyTargetScan::FrozenTargetingUs { .. } => {}
            },
            Some(_) => {}
        }
    } else if peek.retired.is_none()
        && let Some(fmark) = &peek.frozen
        && fast_peek_frozen_source_can_serve(
            workspace,
            pg_hub,
            space,
            fmark,
            &attest_key,
            &naming_key,
            host_now(),
        )?
    {
        return Ok(peek.store_id);
    }

    let timeout = Duration::from_millis(workspace.config().store.lock_timeout_ms);
    let _lock = MoveLock::lock_exclusive(workspace.root(), space.as_str(), timeout)
        .map_err(store_err_to_move_err)?;

    let res = reconcile_locked_inner(
        workspace,
        pg_hub,
        space,
        configured,
        &attest_key,
        &naming_key,
        host_now,
        allow_transition,
    );
    if res.is_ok() {
        clean_cache.evict(space.as_str());
    }
    res
}

#[cfg(feature = "store-postgres")]
fn record_clean_cache(
    clean_cache: &CleanMoveCache,
    space: &SpaceId,
    configured: &str,
    peek: &BackendMoveInspection,
    naming_key: &Zeroizing<[u8; 32]>,
) {
    if !peek.empty
        && let Some(store_id) = &peek.store_id
    {
        let pg_schema = if configured == EMBEDDED_BACKEND {
            None
        } else {
            Some(SchemaName::for_space(naming_key, space.as_str()))
        };
        clean_cache.record(
            space.as_str(),
            CachedCleanSpace {
                backend: configured.to_owned(),
                store_id: store_id.clone(),
                pg_schema,
                raw_embedded_record: peek.raw_embedded_record.clone(),
                raw_pg_bound_record: peek.raw_pg_bound_record.clone(),
            },
        );
    }
}

/// Read-only check for a frozen source: returns `Ok(true)` when the move is still pre-switch
/// (`Copying`, `Verified`, or no target record yet), target is NOT retired for this move, and the
/// freeze has NOT passed `max_freeze_minutes` — meaning no state transition is needed and reads
/// (or `SPACE_MOVING` write refusals) can proceed immediately without waiting on `MoveLock`.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn fast_peek_frozen_source_can_serve(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    fmark: &FreezeMark,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    host_now_ms: i64,
) -> Result<bool, MoveError> {
    let target_backend = fmark.target_backend.as_str();
    let target_rec = load_target_move_record_or_unavailable(
        workspace,
        pg_hub,
        space,
        target_backend,
        &fmark.move_id,
        attest_key,
        naming_key,
    )?;

    // Lightweight target retirement + head-binding check (avoids the 11-table `is_space_tx_empty`
    // scan on every read while a space is frozen, while still verifying that a PostgreSQL target
    // head bound to `mv:...` still has its authentic signed move row).
    let target_retired_for_move = if target_backend == EMBEDDED_BACKEND {
        let target_state = inspect_backend_move_state(
            workspace,
            pg_hub,
            space,
            target_backend,
            attest_key,
            naming_key,
        )
        .map_err(|err| map_target_unavailable_if_store(target_backend, err))?;
        if let Some(ref latest) = target_state.latest_move
            && (latest.id != fmark.move_id
                || !matches!(latest.state, MoveState::Copying | MoveState::Verified))
        {
            return Ok(false);
        }
        target_state
            .retired
            .as_ref()
            .is_some_and(|r| r.move_id == fmark.move_id)
    } else {
        let pool = pg_hub
            .pool_for(target_backend)
            .map_err(|err| map_backend_connect_err(target_backend, err))?;
        let schema = umbel_store_postgres::SchemaName::for_space(naming_key, space.as_str());
        let fast = umbel_store_postgres::inspect_pg_head_fast(&pool, &schema)
            .map_err(|err| map_backend_connect_err(target_backend, err))?;
        let sl = umbel_store_postgres::space_lookup_bytes(naming_key, space.as_str());
        if let Some((head, bound)) = fast {
            if let Some(bound_move_id) =
                umbel_store_postgres::parse_move_bound_store_id(&head.store_id)
            {
                let Some(bound_row) = bound else {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "PostgreSQL store `{}` on `{target_backend}` is bound to move `{bound_move_id}` but its umbel_meta.moves row is missing",
                            head.store_id
                        ),
                    });
                };
                let verified =
                    MoveRecord::verify_pg_row(&bound_row, space.as_str(), &sl, attest_key)
                        .map_err(store_err_to_move_err)?;
                if verified.id != bound_move_id || verified.to.store_id != head.store_id {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "PostgreSQL store `{}` on `{target_backend}` disagrees with bound move record `{}` (`{}`)",
                            head.store_id, verified.id, verified.to.store_id
                        ),
                    });
                }
                if verified.id != fmark.move_id
                    || !matches!(verified.state, MoveState::Copying | MoveState::Verified)
                {
                    return Ok(false);
                }
            }
            head.retired_move_id.as_deref() == Some(fmark.move_id.as_str())
        } else {
            false
        }
    };

    if target_retired_for_move {
        return Ok(false);
    }

    let eff_now = effective_now_ms(workspace, pg_hub, host_now_ms)?;

    match target_rec {
        Some(rec) => {
            if rec.space != space.as_str() {
                return Err(MoveError::Corrupt {
                    reason: format!("target move record `{}` names another space", rec.id),
                });
            }
            match rec.state {
                MoveState::Copying | MoveState::Verified => {
                    verify_freeze_timestamp_matches(&fmark.frozen_at, &rec)?;
                    Ok(!is_freeze_expired(workspace, &rec.frozen_at, eff_now)?)
                }
                MoveState::Switched | MoveState::Retired | MoveState::Aborted => Ok(false),
            }
        }
        None => Ok(!is_freeze_expired(workspace, &fmark.frozen_at, eff_now)?),
    }
}

/// Complete section 6.3 step 4 idempotently on `target_backend` when its signed record is still
/// `switched`, distinguishing concurrent completion (`Retired`) from lasting CAS or transport
/// failures and surfacing lasting failures on stderr without masking the caller's `SPACE_MOVED`
/// fence.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn complete_target_retired_cas(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    rec: &mut MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    now_ms: i64,
    caller: &str,
) {
    if rec.state != MoveState::Switched {
        return;
    }
    rec.state = MoveState::Retired;
    rec.retired_at = Some(format_utc_millis(now_ms));
    match persist_move_record_cas(
        workspace,
        pg_hub,
        space,
        target_backend,
        &[MoveState::Switched],
        rec,
        attest_key,
        naming_key,
        now_ms,
    ) {
        Ok(()) => {}
        Err(MoveError::Store(StoreError::Busy)) => {
            let already_retired = load_verified_move_record(
                workspace,
                pg_hub,
                space,
                target_backend,
                &rec.id,
                attest_key,
                naming_key,
            )
            .ok()
            .flatten()
            .is_some_and(|r| r.state == MoveState::Retired);
            if !already_retired {
                eprintln!(
                    "umbel: {caller} for space `{space}` move `{}` could not advance target `{target_backend}` from switched to retired (CAS mismatch)",
                    rec.id
                );
            }
        }
        Err(err) => {
            eprintln!(
                "umbel: {caller} for space `{space}` move `{}` could not advance target `{target_backend}` to retired: {err:?}",
                rec.id
            );
        }
    }
}

#[cfg(feature = "store-postgres")]
pub(crate) fn reconcile_locked(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    configured: &str,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
) -> Result<Option<String>, MoveError> {
    reconcile_locked_inner(
        workspace, pg_hub, space, configured, attest_key, naming_key, host_now, true,
    )
}

#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn reconcile_locked_inner(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    configured: &str,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
    allow_transition: bool,
) -> Result<Option<String>, MoveError> {
    let st =
        inspect_backend_move_state(workspace, pg_hub, space, configured, attest_key, naming_key)?;
    let now_ms = effective_now_ms(workspace, pg_hub, host_now())?;

    // 1. Configured backend is retired (Row 4 & Revert refusal; aborted target returns
    //    `SPACE_BACKEND_UNSYNCED` consistently on both PostgreSQL and embedded).
    if let Some(rmark) = st.retired {
        let mut cleanup_finished = rmark.completed;
        if !rmark.completed {
            if !allow_transition {
                return Err(MoveError::Store(StoreError::Busy));
            }
            match resume_retire_on_backend(workspace, pg_hub, space, configured) {
                Ok(_) => cleanup_finished = true,
                // Cleanup contention (for example, an old embedded snapshot in another process
                // still holding `handle.lock` after the durable retirement mark is committed)
                // must NOT mask `SPACE_MOVED` / `SPACE_BACKEND_UNSYNCED` with retryable
                // `STORE_BUSY` (§6.3, `#212`). Keep `cleanup_finished = false` so the target
                // record stays `switched` until cleanup finishes on a later open.
                Err(MoveError::Store(StoreError::Busy)) => {}
                Err(err) => return Err(err),
            }
        }
        if st.retired_aborted {
            return Err(MoveError::Unsynced {
                move_id: Some(rmark.move_id),
                reason: "move was aborted".to_owned(),
            });
        }
        // Complete section 6.3 step 4 idempotently on the reachable target ONLY once physical
        // cleanup has completed, so source-side recovery finishes the move even before a target
        // open without advancing `switched -> retired` while old source files remain on disk.
        if cleanup_finished {
            match load_verified_move_record(
                workspace,
                pg_hub,
                space,
                &rmark.target_backend,
                &rmark.move_id,
                attest_key,
                naming_key,
            ) {
                Ok(Some(mut target_rec))
                    if target_rec.space == space.as_str()
                        && target_rec.from.backend == configured
                        && target_rec.to.backend == rmark.target_backend
                        && target_rec.state == MoveState::Switched =>
                {
                    complete_target_retired_cas(
                        workspace,
                        pg_hub,
                        space,
                        &rmark.target_backend,
                        &mut target_rec,
                        attest_key,
                        naming_key,
                        now_ms,
                        "source-side recovery",
                    );
                }
                Ok(_) => {}
                Err(err) => {
                    eprintln!(
                        "umbel: source-side recovery for space `{space}` move `{}` could not inspect target `{}`: {err:?}",
                        rmark.move_id, rmark.target_backend
                    );
                }
            }
        }
        return Err(MoveError::Moved {
            to: rmark.target_backend,
            move_id: Some(rmark.move_id),
        });
    }

    // 2. Configured backend is frozen (Rows 1, 2, 3 — source side).
    if let Some(fmark) = st.frozen {
        if !allow_transition {
            return Err(MoveError::Store(StoreError::Busy));
        }
        reconcile_frozen_source_locked(
            workspace,
            pg_hub,
            space,
            configured,
            &fmark,
            st.store_id.as_deref(),
            attest_key,
            naming_key,
            host_now(),
        )?;
        return Ok(st.store_id);
    }

    // 3. Configured backend carries a move record (Rows 1, 2, 3, 4 — target side).
    if let Some(mut rec) = st.latest_move {
        verify_target_move_record_matches_space(space, configured, st.store_id.as_deref(), &rec)?;
        if !allow_transition
            && matches!(
                rec.state,
                MoveState::Copying | MoveState::Verified | MoveState::Aborted
            )
        {
            return Err(MoveError::Store(StoreError::Busy));
        }
        match rec.state {
            MoveState::Copying => {
                // Unified expiry rule across target open and `spaces.moves` doctor: if the source
                // is still frozen for this `copying` move past `max_freeze_minutes`, auto-abort
                // the target and thaw the source before answering `SPACE_BACKEND_UNSYNCED`.
                let src_state = inspect_backend_move_state(
                    workspace,
                    pg_hub,
                    space,
                    &rec.from.backend,
                    attest_key,
                    naming_key,
                )?;
                if src_state.retired.is_none()
                    && let Some(fmark) = src_state
                        .frozen
                        .as_ref()
                        .filter(|f| f.move_id == rec.id && f.target_backend == configured)
                {
                    let move_id = rec.id.clone();
                    let from_backend = rec.from.backend.clone();
                    let from_store_id = rec.from.store_id.clone();
                    if try_abort_expired_target_freeze(
                        workspace,
                        pg_hub,
                        space,
                        &from_backend,
                        configured,
                        &move_id,
                        Some(&from_store_id),
                        &fmark.frozen_at,
                        Some(rec),
                        attest_key,
                        naming_key,
                        now_ms,
                    )? {
                        return Err(MoveError::Unsynced {
                            move_id: Some(move_id),
                            reason: format!(
                                "source freeze on `{from_backend}` exceeded max_freeze_minutes while `copying` and was aborted"
                            ),
                        });
                    }
                    return Err(MoveError::Unsynced {
                        move_id: Some(move_id),
                        reason: "move is still in state `copying` and has not been verified"
                            .to_owned(),
                    });
                }
                return Err(MoveError::Unsynced {
                    move_id: Some(rec.id),
                    reason: "move is still in state `copying` and has not been verified".to_owned(),
                });
            }
            MoveState::Verified => {
                // Verify target store_id matches the signed move record before switching.
                if st.store_id.as_deref() != Some(rec.to.store_id.as_str()) {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "move `{}` target storeId `{}` disagrees with live store `{:?}`",
                            rec.id, rec.to.store_id, st.store_id
                        ),
                    });
                }
                // §6.3 switch step 1: require the matching frozen source (not retired), matching
                // `from.storeId`, and recomputed source content digest == `rec.digest` before
                // recording `switched`.
                let src_state = inspect_backend_move_state(
                    workspace,
                    pg_hub,
                    space,
                    &rec.from.backend,
                    attest_key,
                    naming_key,
                )?;
                let source_freeze = if src_state.retired.is_none() {
                    src_state
                        .frozen
                        .as_ref()
                        .filter(|f| f.move_id == rec.id && f.target_backend == configured)
                } else {
                    None
                };
                let Some(fmark) = source_freeze else {
                    return Err(MoveError::Unsynced {
                        move_id: Some(rec.id),
                        reason: format!(
                            "source backend `{}` is no longer frozen for this move; cannot switch without risking lost writes",
                            rec.from.backend
                        ),
                    });
                };
                // Validate source freeze timestamp matches the authenticated signed record (`#244`).
                verify_freeze_timestamp_matches(&fmark.frozen_at, &rec)?;
                // Unified expiry rule across target open and `spaces.moves` doctor: if the
                // source's freeze has already passed `max_freeze_minutes`, auto-abort instead of
                // switching and return `SPACE_BACKEND_UNSYNCED`.
                if is_freeze_expired(workspace, &rec.frozen_at, now_ms)? {
                    let move_id = rec.id.clone();
                    let from_backend = rec.from.backend.clone();
                    let from_store_id = rec.from.store_id.clone();
                    let _ = try_abort_expired_target_freeze(
                        workspace,
                        pg_hub,
                        space,
                        &from_backend,
                        configured,
                        &move_id,
                        Some(&from_store_id),
                        &fmark.frozen_at,
                        Some(rec),
                        attest_key,
                        naming_key,
                        now_ms,
                    )?;
                    return Err(MoveError::Unsynced {
                        move_id: Some(move_id),
                        reason: format!(
                            "source freeze on `{from_backend}` exceeded max_freeze_minutes before switch and was aborted"
                        ),
                    });
                }
                if src_state.store_id.as_deref() != Some(rec.from.store_id.as_str()) {
                    let move_id = rec.id.clone();
                    return Err(MoveError::Unsynced {
                        move_id: Some(move_id),
                        reason: format!(
                            "move `{}` source storeId `{}` disagrees with live source `{:?}`",
                            rec.id, rec.from.store_id, src_state.store_id
                        ),
                    });
                }
                verify_backend_before_switch(
                    workspace,
                    pg_hub,
                    space,
                    &rec.from.backend,
                    &rec.id,
                    &rec.from.store_id,
                    "source",
                    &rec.digest,
                    false,
                )?;
                // Re-run target `check()` and `content_digest` before switching and retiring the
                // source so a damaged or altered target refuses to switch without harming the
                // intact frozen source.
                verify_backend_before_switch(
                    workspace,
                    pg_hub,
                    space,
                    configured,
                    &rec.id,
                    &rec.to.store_id,
                    "target",
                    &rec.digest,
                    true,
                )?;

                let aux_now = effective_now_ms(workspace, pg_hub, host_now())?;
                // Compare auxiliary move state (`record_kinds` declarations and active
                // `memory_erase_requests` / dry runs) at the same `aux_now` before switching
                // so a missing approval or standalone kind declaration refuses to switch without
                // retiring the frozen source.
                let target_guard = Some((rec.id.as_str(), rec.to.store_id.as_str()));
                let src_aux = super::channel::export_backend_move_aux(
                    workspace,
                    pg_hub,
                    space,
                    &rec.from.backend,
                    None,
                    aux_now,
                )?;
                let dst_aux = super::channel::export_backend_move_aux(
                    workspace,
                    pg_hub,
                    space,
                    configured,
                    target_guard,
                    aux_now,
                )?;
                if src_aux != dst_aux {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "target `{configured}` auxiliary move state (record_kinds / active memory_erase_requests / erasure outbox) disagrees with frozen source `{}` before switch",
                            rec.from.backend
                        ),
                    });
                }
                // Compare deterministic lexical index digests between frozen source and target
                // before switching so a missing or corrupted target lexical index refuses to
                // switch without retiring the frozen source.
                let src_idx_digest = super::channel::compute_backend_lexical_digest(
                    workspace,
                    pg_hub,
                    space,
                    &rec.from.backend,
                    None,
                )?;
                let dst_idx_digest = super::channel::compute_backend_lexical_digest(
                    workspace,
                    pg_hub,
                    space,
                    configured,
                    target_guard,
                )?;
                if src_idx_digest != dst_idx_digest {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "target `{configured}` lexical index digest `{dst_idx_digest}` disagrees with frozen source `{}` `{src_idx_digest}` before switch",
                            rec.from.backend
                        ),
                    });
                }
                // Compare `graph.applied()` checkpoints between frozen source and target before
                // switching so a regressed empty-graph checkpoint refuses to retire the source.
                let src_graph_applied = super::channel::read_backend_graph_applied(
                    workspace,
                    pg_hub,
                    space,
                    &rec.from.backend,
                    None,
                )?;
                let dst_graph_applied = super::channel::read_backend_graph_applied(
                    workspace,
                    pg_hub,
                    space,
                    configured,
                    target_guard,
                )?;
                if src_graph_applied != dst_graph_applied {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "target `{configured}` graph applied revision {dst_graph_applied} disagrees with frozen source `{}` {src_graph_applied} before switch",
                            rec.from.backend
                        ),
                    });
                }

                // Atomically re-authenticate the locked target move record (`#235`) AND re-read
                // the authoritative clock AFTER acquiring target transition locks (`#234`) before
                // committing `verified -> switched`. If verification or lock wait crossed
                // `max_freeze_minutes`, auto-abort and thaw instead of switching past deadline.
                super::record::pause_point_ws(workspace.root(), "move-before-switch-cas");
                let switched_now = match persist_switch_move_record_cas(
                    workspace,
                    pg_hub,
                    space,
                    configured,
                    &mut rec,
                    attest_key,
                    naming_key,
                    std::sync::Arc::clone(&host_now),
                )? {
                    SwitchCasOutcome::Switched(ts) => ts,
                    SwitchCasOutcome::FreezeExpired(expired_now) => {
                        let move_id = rec.id.clone();
                        let from_backend = rec.from.backend.clone();
                        let from_store_id = rec.from.store_id.clone();
                        let _ = try_abort_expired_target_freeze(
                            workspace,
                            pg_hub,
                            space,
                            &from_backend,
                            configured,
                            &move_id,
                            Some(&from_store_id),
                            &fmark.frozen_at,
                            Some(rec),
                            attest_key,
                            naming_key,
                            expired_now,
                        )?;
                        return Err(MoveError::Unsynced {
                            move_id: Some(move_id),
                            reason: format!(
                                "source freeze on `{from_backend}` exceeded max_freeze_minutes before switch commit and was aborted"
                            ),
                        });
                    }
                };
                crash_point("move-after-switched");
                super::recovery::finish_source_retire_for_switched(
                    workspace,
                    pg_hub,
                    space,
                    configured,
                    &mut rec,
                    attest_key,
                    naming_key,
                    switched_now,
                )?;
                return Ok(st.store_id);
            }
            MoveState::Switched => {
                // Require the live target head to still hold the signed `to.storeId` before
                // retiring the frozen source so a surviving move record on a missing or replaced
                // target can never destroy the only live copy on the source. For embedded targets,
                // verify `store.sqlite3` exists with matching `meta.store_id` AND establish D240's
                // `move.json` observer durability barrier before retiring the peer.
                if st.store_id.as_deref() != Some(rec.to.store_id.as_str()) {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "switched move `{}` target `{configured}` no longer holds signed storeId `{}` (live `{:?}`)",
                            rec.id, rec.to.store_id, st.store_id
                        ),
                    });
                }
                if configured == EMBEDDED_BACKEND {
                    verify_live_switched_embedded_target(workspace, space, &rec.to.store_id)?;
                }
                super::recovery::finish_source_retire_for_switched(
                    workspace, pg_hub, space, configured, &mut rec, attest_key, naming_key, now_ms,
                )?;
                return Ok(st.store_id);
            }
            MoveState::Retired => return Ok(st.store_id),
            MoveState::Aborted => {
                // Only retire when the live store identity matches `rec.to.store_id`, so an old
                // aborted record can never retire a re-provisioned live store.
                if st.store_id.as_deref() == Some(rec.to.store_id.as_str()) {
                    let mark = RetiredMark {
                        move_id: rec.id.clone(),
                        target_backend: rec.from.backend.clone(),
                        retired_at: format_utc_millis(now_ms),
                        completed: false,
                    };
                    retire_backend_for_move(
                        workspace,
                        pg_hub,
                        space,
                        configured,
                        mark,
                        Some(&rec.to.store_id),
                        true,
                        Some(&rec),
                    )?;
                }
                return Err(MoveError::Unsynced {
                    move_id: Some(rec.id),
                    reason: "move was aborted".to_owned(),
                });
            }
        }
    }

    // 4. Empty target with no move record yet: check if another backend is frozen targeting us
    //    (e.g. crash at `move-after-freeze` followed by premature config switch). Preserve
    //    indeterminate results when any candidate backend is unreachable.
    if st.empty {
        match scan_other_backends_for_empty_target(
            workspace, pg_hub, space, configured, attest_key, naming_key,
        )? {
            EmptyTargetScan::FrozenTargetingUs {
                source_backend,
                source_store_id,
                mark,
            } => {
                if !allow_transition {
                    return Err(MoveError::Store(StoreError::Busy));
                }
                // Unified expiry rule across target open and `spaces.moves` doctor: if the freeze
                // exceeded `max_freeze_minutes` after `move-after-freeze` (before target prepare),
                // commit the durable abort tombstone (when PG) and thaw the source.
                if try_abort_expired_target_freeze(
                    workspace,
                    pg_hub,
                    space,
                    &source_backend,
                    configured,
                    &mark.move_id,
                    source_store_id.as_deref(),
                    &mark.frozen_at,
                    None,
                    attest_key,
                    naming_key,
                    now_ms,
                )? {
                    return Err(MoveError::Unsynced {
                        move_id: Some(mark.move_id),
                        reason: format!(
                            "source freeze on `{source_backend}` exceeded max_freeze_minutes before target prepare and was aborted"
                        ),
                    });
                }
                return Err(MoveError::Unsynced {
                    move_id: Some(mark.move_id),
                    reason: "source is frozen for a move that has not yet been copied or verified on this target"
                        .to_owned(),
                });
            }
            EmptyTargetScan::AuthoritativeElsewhere {
                move_id, reason, ..
            } => {
                return Err(MoveError::Unsynced { move_id, reason });
            }
            EmptyTargetScan::Indeterminate { backend, reason } => {
                return Err(MoveError::TargetUnavailable { backend, reason });
            }
            EmptyTargetScan::None => {}
        }
    }

    Ok(st.store_id)
}

#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn reconcile_frozen_source_locked(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    source_backend: &str,
    fmark: &FreezeMark,
    source_store_id: Option<&str>,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    host_now_ms: i64,
) -> Result<(), MoveError> {
    let target_backend = fmark.target_backend.as_str();
    let target_rec = load_target_move_record_or_unavailable(
        workspace,
        pg_hub,
        space,
        target_backend,
        &fmark.move_id,
        attest_key,
        naming_key,
    )?;
    let target_state = inspect_backend_move_state(
        workspace,
        pg_hub,
        space,
        target_backend,
        attest_key,
        naming_key,
    )
    .map_err(|err| map_target_unavailable_if_store(target_backend, err))?;

    let now_ms = effective_now_ms(workspace, pg_hub, host_now_ms)?;

    if let Some(mut rec) = target_rec {
        if rec.space != space.as_str() {
            return Err(MoveError::Corrupt {
                reason: format!("target move record `{}` names another space", rec.id),
            });
        }
        match rec.state {
            MoveState::Switched | MoveState::Retired => {
                // Row 3: target already switched — verify BOTH live target storeId AND live source
                // storeId match the signed record before retiring the source, then answer SPACE_MOVED.
                if rec.to.backend != target_backend
                    || target_state.retired.is_some()
                    || target_state.store_id.as_deref() != Some(rec.to.store_id.as_str())
                {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "switched move `{}` target `{target_backend}` no longer holds signed storeId `{}` (live `{:?}`, retired={})",
                            rec.id,
                            rec.to.store_id,
                            target_state.store_id,
                            target_state.retired.is_some()
                        ),
                    });
                }
                if target_backend == EMBEDDED_BACKEND {
                    verify_live_switched_embedded_target(workspace, space, &rec.to.store_id)?;
                }
                if source_store_id != Some(rec.from.store_id.as_str()) {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "move `{}` source storeId `{}` disagrees with live source `{source_store_id:?}`",
                            rec.id, rec.from.store_id
                        ),
                    });
                }
                let rmark = RetiredMark {
                    move_id: fmark.move_id.clone(),
                    target_backend: target_backend.to_owned(),
                    retired_at: format_utc_millis(now_ms),
                    completed: false,
                };
                let mut cleanup_finished = false;
                match retire_backend_for_move(
                    workspace,
                    pg_hub,
                    space,
                    source_backend,
                    rmark,
                    Some(&rec.from.store_id),
                    false,
                    Some(&rec),
                ) {
                    Ok(()) => cleanup_finished = true,
                    Err(MoveError::Store(StoreError::Busy)) => {
                        // If the matching retirement mark was already durably committed (for
                        // example, an old embedded snapshot holding `handle.lock` during physical
                        // cleanup, `#223`), answer `SPACE_MOVED` without prematurely advancing
                        // the target from `switched` to `retired`. Preserve `Busy` for contention
                        // before the durable mark is written.
                        let marked = inspect_backend_move_state(
                            workspace,
                            pg_hub,
                            space,
                            source_backend,
                            attest_key,
                            naming_key,
                        )
                        .ok()
                        .and_then(|s| s.retired.map(|rm| (rm, s.retired_aborted)))
                        .is_some_and(|(rm, aborted)| {
                            !aborted
                                && rm.move_id == fmark.move_id
                                && rm.target_backend == target_backend
                        });
                        if !marked {
                            return Err(MoveError::Store(StoreError::Busy));
                        }
                    }
                    Err(err) => return Err(err),
                }
                if cleanup_finished {
                    complete_target_retired_cas(
                        workspace,
                        pg_hub,
                        space,
                        target_backend,
                        &mut rec,
                        attest_key,
                        naming_key,
                        now_ms,
                        "frozen-source recovery",
                    );
                }
                return Err(MoveError::Moved {
                    to: target_backend.to_owned(),
                    move_id: Some(fmark.move_id.clone()),
                });
            }
            MoveState::Aborted => {
                // Abort already recorded on target; ensure target is retired and thaw source.
                let _ = abort_target_and_thaw_source(
                    workspace,
                    pg_hub,
                    space,
                    source_backend,
                    target_backend,
                    &fmark.move_id,
                    source_store_id,
                    Some(&fmark.frozen_at),
                    Some(rec),
                    attest_key,
                    naming_key,
                    now_ms,
                )?;
                return Ok(());
            }
            MoveState::Copying | MoveState::Verified => {
                // D240: if an earlier embedded abort left `move.json` in `aborted` or `retiring`,
                // roll it forward to durable `retired` (keys destroyed and durability barrier
                // passed) BEFORE thawing the source. If `handle.lock` is still pinned (`Busy`),
                // fail retryable `Busy` instead of thawing prematurely.
                if let Some(t_ret) = &target_state.retired
                    && t_ret.move_id == fmark.move_id
                {
                    if !t_ret.completed || target_backend == EMBEDDED_BACKEND {
                        let _ = resume_retire_on_backend(workspace, pg_hub, space, target_backend)?;
                    }
                    let _ = thaw_backend_for_move(
                        workspace,
                        pg_hub,
                        space,
                        source_backend,
                        &fmark.move_id,
                        source_store_id,
                    )?;
                    return Ok(());
                }
                verify_freeze_timestamp_matches(&fmark.frozen_at, &rec)?;
                if is_freeze_expired(workspace, &rec.frozen_at, now_ms)? {
                    abort_target_and_thaw_source(
                        workspace,
                        pg_hub,
                        space,
                        source_backend,
                        target_backend,
                        &fmark.move_id,
                        source_store_id,
                        Some(&fmark.frozen_at),
                        Some(rec),
                        attest_key,
                        naming_key,
                        now_ms,
                    )?;
                    return Ok(());
                }
                // Still frozen within `max_freeze_minutes`: reads work, writes fail `SPACE_MOVING`.
                return Ok(());
            }
        }
    }

    // Target holds no move record yet (crashed right after freeze, or target was already retired
    // during an abort whose thaw crashed). Route BOTH target-retired recovery and expired-freeze
    // auto-abort through `abort_target_and_thaw_source(..., None, ...)` so PostgreSQL targets
    // commit an `aborted` tombstone before the source is thawed (preventing a paused mover on
    // another host from later preparing a `copying`/`verified` orphan alongside a writable source).
    let target_retired_same = target_state
        .retired
        .as_ref()
        .is_some_and(|r| r.move_id == fmark.move_id);
    if target_retired_same || is_freeze_expired(workspace, &fmark.frozen_at, now_ms)? {
        let _ = abort_target_and_thaw_source(
            workspace,
            pg_hub,
            space,
            source_backend,
            target_backend,
            &fmark.move_id,
            source_store_id,
            Some(&fmark.frozen_at),
            None,
            attest_key,
            naming_key,
            now_ms,
        )?;
    }
    Ok(())
}

#[cfg(feature = "store-postgres")]
fn load_target_move_record_or_unavailable(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    move_id: &str,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
) -> Result<Option<MoveRecord>, MoveError> {
    match load_verified_move_record(
        workspace,
        pg_hub,
        space,
        target_backend,
        move_id,
        attest_key,
        naming_key,
    ) {
        Ok(rec) => Ok(rec),
        Err(err) => Err(map_target_unavailable_if_store(target_backend, err)),
    }
}

#[cfg(feature = "store-postgres")]
fn map_target_unavailable_if_store(target_backend: &str, err: MoveError) -> MoveError {
    match err {
        MoveError::TargetUnavailable { backend, reason } => {
            MoveError::TargetUnavailable { backend, reason }
        }
        MoveError::Store(StoreError::Unavailable { .. }) => MoveError::TargetUnavailable {
            backend: target_backend.to_owned(),
            reason: "target backend cannot be reached".to_owned(),
        },
        MoveError::Store(StoreError::Invalid(reason)) => MoveError::TargetUnavailable {
            backend: target_backend.to_owned(),
            reason,
        },
        other => other,
    }
}
