//! `spaces.moves` workspace doctor check (phase 6 specification, section 7.2).
//!
//! Serializes per space with open-time roll-forward and `store-move` / `store-move-abort` via
//! `<workspace>/state/locks/move-<space>.lock`, and reports:
//! - `fail` when a space's configured backend disagrees with a switched move or holds a `copying`
//!   move record;
//! - `fail` when a move record's `mac` or plain columns fail verification (`STORE_CORRUPT`);
//! - `fail` when a freeze has passed `store.max_freeze_minutes`, auto-aborting the pre-switch
//!   move only after verifying the target has not switched (failing closed without thawing when
//!   the target is unreachable);
//! - `warn` when a retirement is unfinished (`completed == false` or `switched` awaiting retire)
//!   or a move freeze is actively in progress within `max_freeze_minutes`;
//! - `pass` otherwise.

use std::path::Path;

use crate::backends::has_backend_config;
use crate::doctor::Check;
use crate::workspace::{Config, FoundBy, Layout, Located, Overrides, Workspace};

/// Doctor check id for space move health (phase 6 specification, section 7.2).
pub(crate) const SPACES_MOVES_CHECK: &str = "spaces.moves";

/// Whether any embedded space directory holds move evidence (`move.json`, `frozen.json`, or a
/// move-bound `store_id`, so `spaces.moves` still flags orphaned marks or unverified embedded
/// targets even if `[backends]` was removed from `umbel.toml`).
#[must_use]
pub(crate) fn any_embedded_move_marks(
    config: &Config,
    root: &Path,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: Option<
        &Workspace,
    >,
) -> bool {
    let layout = Layout::new(root);
    #[cfg(feature = "store-embedded")]
    let local_limit = if workspace.is_none() {
        Some(umbel_store_embedded::ConnectionLimit::new(1))
    } else {
        None
    };
    #[cfg(feature = "store-embedded")]
    let limit = workspace
        .map(Workspace::connection_limit)
        .or(local_limit.as_ref());
    config.spaces.iter().any(|space| {
        let dir = layout.space_state_dir(&space.id);
        matches!(
            crate::store::probe_embedded_move_evidence_in_dir_with_limit(
                &dir,
                config.store.lock_timeout_ms,
                #[cfg(feature = "store-embedded")]
                limit,
            ),
            Ok(true) | Err(umbel_store::StoreError::Busy)
        )
    })
}

/// Run the `spaces.moves` doctor check for a workspace parsed at `root`, reusing `workspace`'s
/// shared [`umbel_store_embedded::ConnectionLimit`] (D204) whenever called from a live host while
/// reflecting freshly parsed on-disk `config`.
pub(crate) fn check_spaces_moves_config(
    config: &Config,
    root: &Path,
    now_ms: i64,
    workspace: Option<&Workspace>,
) -> Check {
    if let Some(ws) = workspace {
        let refreshed = ws.with_fresh_config(config.clone());
        return check_spaces_moves(&refreshed, now_ms);
    }
    let located = Located {
        root: root.to_path_buf(),
        found_by: FoundBy::Flag,
    };
    match Workspace::open_located_without_state_init(&located, &Overrides::default()) {
        Ok(workspace) => check_spaces_moves(&workspace, now_ms),
        Err(_) if any_embedded_move_marks(config, root, None) => Check::fail(
            SPACES_MOVES_CHECK,
            "workspace could not be opened to inspect embedded move marks",
            "Check umbel.toml and workspace access, then rerun workspace-doctor.",
        ),
        Err(_) => {
            if !has_backend_config(config) {
                Check::pass(SPACES_MOVES_CHECK, "no space moves in progress")
            } else {
                Check::skip(
                    SPACES_MOVES_CHECK,
                    "workspace could not be opened to inspect space moves",
                )
            }
        }
    }
}

/// Run the `spaces.moves` doctor check across every declared space in `workspace`.
pub(crate) fn check_spaces_moves(workspace: &Workspace, now_ms: i64) -> Check {
    if !has_backend_config(workspace.config()) {
        #[cfg(feature = "store-embedded")]
        {
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let mut fails = Vec::new();
            let mut warns = Vec::new();
            for space_cfg in &workspace.config().spaces {
                let space = &space_cfg.id;
                let space_dir = workspace.layout().space_state_dir(space);
                match crate::store::probe_embedded_move_evidence_in_dir_with_limit(
                    &space_dir,
                    workspace.config().store.lock_timeout_ms,
                    Some(workspace.connection_limit()),
                ) {
                    Ok(false) => continue,
                    Ok(true) => {}
                    Err(umbel_store::StoreError::Busy) => {
                        fails.push(format!(
                            "space `{space}` move state could not be inspected: store is busy"
                        ));
                        continue;
                    }
                    Err(_) => continue,
                }
                match umbel_store_embedded::inspect_embedded_move_state_with_limit(
                    &space_dir,
                    opts,
                    Some(workspace.connection_limit()),
                ) {
                    Ok(st) => {
                        if let Some(rmark) = st.retired {
                            fails.push(format!(
                                "space `{space}` is retired (moved to `{}`), but umbel.toml configures `embedded`",
                                rmark.target_backend
                            ));
                        } else if let Some(fmark) = st.frozen {
                            warns.push(format!(
                                "space `{space}` is frozen for move `{}` to `{}`",
                                fmark.move_id, fmark.target_backend
                            ));
                        } else if st.move_record_json.is_some()
                            || st
                                .store_id
                                .as_deref()
                                .is_some_and(|sid| sid.starts_with("mv:"))
                        {
                            fails.push(format!(
                                "space `{space}` embedded store holds a move binding without [backends]/[keyring] configured to verify it"
                            ));
                        }
                    }
                    Err(err) => {
                        fails.push(format!("space `{space}` move state is corrupt: {err}"));
                    }
                }
            }
            if !fails.is_empty() {
                return Check::fail(
                    SPACES_MOVES_CHECK,
                    fails.join("; "),
                    "Update spaces.<space>.backend in umbel.toml or run `umbel call store-move-abort space=<space>`.",
                );
            }
            if !warns.is_empty() {
                return Check::warn(
                    SPACES_MOVES_CHECK,
                    warns.join("; "),
                    "Complete the move or run `umbel call store-move-abort space=<space>`.",
                );
            }
        }
        return Check::pass(SPACES_MOVES_CHECK, "no space moves in progress");
    }

    #[cfg(not(feature = "store-postgres"))]
    {
        let _ = now_ms;
        Check::skip(
            SPACES_MOVES_CHECK,
            "built without store-postgres; cannot inspect PostgreSQL space moves",
        )
    }

    #[cfg(feature = "store-postgres")]
    {
        check_spaces_moves_pg(workspace, now_ms)
    }
}

#[cfg(feature = "store-postgres")]
fn check_spaces_moves_pg(workspace: &Workspace, now_ms: i64) -> Check {
    use std::sync::Arc;
    use std::time::Duration;

    use umbel_store_postgres::{ATTEST_KEY, NAMING_KEY};

    use super::ops::{effective_now_ms, inspect_backend_move_state, load_verified_move_record};
    use super::reconcile::{MoveError, abort_target_and_thaw_source, is_freeze_expired};
    use super::record::{MoveLock, MoveState};
    use super::recovery::TargetAbortDisposition;
    use crate::backends::postgres::PgBackendHub;
    use crate::workspace::EMBEDDED_BACKEND;

    let pg_hub = PgBackendHub::new(Arc::new(workspace.clone()));
    let (keyring, _, _) = match pg_hub.keyring() {
        Ok(k) => k,
        Err(umbel_store::StoreError::NotProvisioned) => {
            return Check::skip(
                SPACES_MOVES_CHECK,
                "keyring is not initialized yet; run store-init first",
            );
        }
        Err(err) => {
            return Check::fail(
                SPACES_MOVES_CHECK,
                format!("cannot open keyring to verify move records: {err}"),
                "Run `umbel call store-init` and verify [keyring] connectivity.",
            );
        }
    };
    let naming_key = match keyring.load_long_lived_key(NAMING_KEY) {
        Ok(k) => k,
        Err(err) => {
            return Check::fail(
                SPACES_MOVES_CHECK,
                format!("cannot load naming key to inspect space moves: {err}"),
                "Run `umbel call store-init` or verify [keyring].",
            );
        }
    };
    let attest_key = match keyring.load_long_lived_key(ATTEST_KEY) {
        Ok(k) => k,
        Err(err) => {
            return Check::fail(
                SPACES_MOVES_CHECK,
                format!("cannot load attest key to verify move MACs: {err}"),
                "Run `umbel call store-init` or verify [keyring].",
            );
        }
    };

    let timeout = Duration::from_millis(workspace.config().store.lock_timeout_ms);
    let mut fails: Vec<String> = Vec::new();
    let mut warns: Vec<String> = Vec::new();

    for space_cfg in &workspace.config().spaces {
        let space = &space_cfg.id;
        let configured = workspace.config().backends.backend_of(space);
        let _lock = match MoveLock::lock_exclusive(workspace.root(), space.as_str(), timeout) {
            Ok(l) => l,
            Err(err) => {
                warns.push(format!(
                    "space `{space}` move lock busy while inspecting: {err}"
                ));
                continue;
            }
        };

        let st = match inspect_backend_move_state(
            workspace,
            &pg_hub,
            space,
            configured,
            &attest_key,
            &naming_key,
        ) {
            Ok(st) => st,
            Err(MoveError::Corrupt { reason }) => {
                fails.push(format!(
                    "space `{space}` on `{configured}` failed move MAC verification: {reason}"
                ));
                continue;
            }
            Err(MoveError::TargetUnavailable { backend, reason }) => {
                fails.push(format!(
                    "space `{space}` configured backend `{backend}` is unreachable: {reason}"
                ));
                continue;
            }
            Err(err) => {
                fails.push(format!(
                    "space `{space}` move inspection failed on `{configured}`: {err:?}"
                ));
                continue;
            }
        };

        // 1. Configured backend is retired -> config disagrees with a switched move.
        if let Some(rmark) = &st.retired {
            fails.push(format!(
                "space `{space}` moved to `{}` (move `{}`), but umbel.toml still configures `{configured}`",
                rmark.target_backend, rmark.move_id
            ));
            if !rmark.completed {
                warns.push(format!(
                    "space `{space}` on `{configured}` has an unfinished retirement for move `{}`",
                    rmark.move_id
                ));
            }
            continue;
        }

        // 2. Configured backend is frozen -> check target for switch vs expired freeze.
        if let Some(fmark) = &st.frozen {
            let target = fmark.target_backend.as_str();
            match load_verified_move_record(
                workspace,
                &pg_hub,
                space,
                target,
                &fmark.move_id,
                &attest_key,
                &naming_key,
            ) {
                Ok(Some(rec)) if matches!(rec.state, MoveState::Switched | MoveState::Retired) => {
                    fails.push(format!(
                        "space `{space}` already switched to `{target}` (move `{}`), but umbel.toml still configures `{configured}`",
                        fmark.move_id
                    ));
                }
                Ok(Some(rec)) if rec.state == MoveState::Aborted => {
                    // An abort already committed durably on `target` (including an interrupted
                    // pre-prepare abort tombstone before source thaw, `#268`): finish target
                    // cleanup and guarded source thaw immediately without waiting for
                    // `max_freeze_minutes`.
                    let eff_now = match effective_now_ms(workspace, &pg_hub, now_ms) {
                        Ok(ms) => ms,
                        Err(err) => {
                            fails.push(format!(
                                "space `{space}` aborted move `{}` could not read clock for recovery: {err:?}",
                                fmark.move_id
                            ));
                            continue;
                        }
                    };
                    match abort_target_and_thaw_source(
                        workspace,
                        &pg_hub,
                        space,
                        configured,
                        target,
                        &fmark.move_id,
                        st.store_id.as_deref(),
                        Some(&fmark.frozen_at),
                        Some(rec),
                        &attest_key,
                        &naming_key,
                        eff_now,
                    ) {
                        Ok(outcome) => {
                            let still_frozen = if outcome.source_thawed {
                                false
                            } else {
                                inspect_backend_move_state(
                                    workspace,
                                    &pg_hub,
                                    space,
                                    configured,
                                    &attest_key,
                                    &naming_key,
                                )
                                .ok()
                                .is_some_and(|after| after.frozen.is_some())
                            };
                            if still_frozen {
                                fails.push(format!(
                                    "space `{space}` interrupted abort for move `{}` left `{configured}` frozen",
                                    fmark.move_id
                                ));
                            } else {
                                match outcome.target {
                                    TargetAbortDisposition::NotPrepared => {
                                        if outcome.source_thawed {
                                            warns.push(format!(
                                                "space `{space}` finished interrupted pre-prepare abort recovery for move `{}` and thawed `{configured}` (no target had been prepared on `{target}`)",
                                                fmark.move_id
                                            ));
                                        } else {
                                            warns.push(format!(
                                                "space `{space}` finished interrupted pre-prepare abort recovery for move `{}` (`{configured}` was already thawed; no target had been prepared on `{target}`)",
                                                fmark.move_id
                                            ));
                                        }
                                    }
                                    TargetAbortDisposition::Retired => {
                                        if outcome.source_thawed {
                                            warns.push(format!(
                                                "space `{space}` finished interrupted abort recovery for move `{}` and thawed `{configured}`",
                                                fmark.move_id
                                            ));
                                        } else {
                                            warns.push(format!(
                                                "space `{space}` finished interrupted abort cleanup for move `{}` (`{configured}` was already thawed)",
                                                fmark.move_id
                                            ));
                                        }
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            fails.push(format!(
                                "space `{space}` interrupted abort for move `{}` could not finish thawing `{configured}`: {err:?}",
                                fmark.move_id
                            ));
                        }
                    }
                }
                Ok(target_rec) => {
                    let eff_now = match effective_now_ms(workspace, &pg_hub, now_ms) {
                        Ok(ms) => ms,
                        Err(err) => {
                            fails.push(format!(
                                "space `{space}` is frozen for move `{}` to `{target}`, but the authoritative freeze clock is unavailable: {err:?}",
                                fmark.move_id
                            ));
                            continue;
                        }
                    };
                    let effective_frozen_at = match &target_rec {
                        Some(rec) => {
                            if let Err(err) =
                                super::ops::verify_freeze_timestamp_matches(&fmark.frozen_at, rec)
                            {
                                fails.push(format!(
                                    "space `{space}` freeze timestamp check failed for move `{}`: {err:?}",
                                    fmark.move_id
                                ));
                                continue;
                            }
                            rec.frozen_at.as_str()
                        }
                        None => fmark.frozen_at.as_str(),
                    };
                    let expired = match is_freeze_expired(workspace, effective_frozen_at, eff_now) {
                        Ok(exp) => exp,
                        Err(err) => {
                            fails.push(format!(
                                "space `{space}` freeze timestamp is invalid for move `{}`: {err:?}",
                                fmark.move_id
                            ));
                            continue;
                        }
                    };
                    if expired {
                        match abort_target_and_thaw_source(
                            workspace,
                            &pg_hub,
                            space,
                            configured,
                            target,
                            &fmark.move_id,
                            st.store_id.as_deref(),
                            Some(&fmark.frozen_at),
                            target_rec,
                            &attest_key,
                            &naming_key,
                            eff_now,
                        ) {
                            Ok(_) => {
                                fails.push(format!(
                                    "space `{space}` freeze for move `{}` to `{target}` exceeded max_freeze_minutes ({}) and was aborted",
                                    fmark.move_id, workspace.config().backends.max_freeze_minutes
                                ));
                            }
                            Err(err) => {
                                fails.push(format!(
                                    "space `{space}` expired freeze for move `{}` could not be aborted: {err:?}",
                                    fmark.move_id
                                ));
                            }
                        }
                    } else {
                        warns.push(format!(
                            "space `{space}` is frozen for move `{}` to `{target}`",
                            fmark.move_id
                        ));
                    }
                }
                Err(MoveError::Corrupt { reason }) => {
                    fails.push(format!(
                        "space `{space}` target `{target}` move record is corrupt: {reason}"
                    ));
                }
                Err(MoveError::TargetUnavailable { backend, reason }) => {
                    fails.push(format!(
                        "space `{space}` is frozen for move `{}` to `{backend}`, which is unreachable ({reason}); not thawing",
                        fmark.move_id
                    ));
                }
                Err(err) => {
                    fails.push(format!(
                        "space `{space}` target `{target}` check failed: {err:?}"
                    ));
                }
            }
            continue;
        }

        // 3. Configured backend carries a move record (target side).
        if let Some(rec) = &st.latest_move {
            if let Err(err) = super::ops::verify_target_move_record_matches_space(
                space,
                configured,
                st.store_id.as_deref(),
                rec,
            ) {
                fails.push(format!(
                    "space `{space}` on `{configured}` failed destination identity check: {err:?}"
                ));
                continue;
            }
            match rec.state {
                MoveState::Copying | MoveState::Verified => {
                    let mut auto_aborted = false;
                    match inspect_backend_move_state(
                        workspace,
                        &pg_hub,
                        space,
                        &rec.from.backend,
                        &attest_key,
                        &naming_key,
                    ) {
                        Ok(src_st) => {
                            let matching_freeze = if src_st.retired.is_none() {
                                src_st.frozen.as_ref().filter(|f| {
                                    f.move_id == rec.id && f.target_backend == configured
                                })
                            } else {
                                None
                            };
                            if let Some(fmark) = matching_freeze {
                                match effective_now_ms(workspace, &pg_hub, now_ms) {
                                    Ok(eff_now) => {
                                        match super::reconcile::try_abort_expired_target_freeze(
                                            workspace,
                                            &pg_hub,
                                            space,
                                            &rec.from.backend,
                                            configured,
                                            &rec.id,
                                            Some(&rec.from.store_id),
                                            &fmark.frozen_at,
                                            Some(rec.clone()),
                                            &attest_key,
                                            &naming_key,
                                            eff_now,
                                        ) {
                                            Ok(true) => {
                                                auto_aborted = true;
                                                fails.push(format!(
                                                    "space `{space}` freeze for move `{}` on `{}` exceeded max_freeze_minutes ({}) and was aborted",
                                                    rec.id,
                                                    rec.from.backend,
                                                    workspace.config().backends.max_freeze_minutes
                                                ));
                                            }
                                            Ok(false) => {}
                                            Err(err) => {
                                                auto_aborted = true;
                                                fails.push(format!(
                                                    "space `{space}` expired freeze for move `{}` could not be aborted: {err:?}",
                                                    rec.id
                                                ));
                                            }
                                        }
                                    }
                                    Err(err) => {
                                        auto_aborted = true;
                                        fails.push(format!(
                                            "space `{space}` authoritative clock unavailable while checking freeze expiry for move `{}`: {err:?}",
                                            rec.id
                                        ));
                                    }
                                }
                            } else if rec.state == MoveState::Verified {
                                auto_aborted = true;
                                fails.push(format!(
                                    "space `{space}` on `{configured}` holds verified move `{}`, but source `{}` is no longer frozen for this move; open will fail SPACE_BACKEND_UNSYNCED",
                                    rec.id, rec.from.backend
                                ));
                            }
                        }
                        Err(MoveError::Corrupt { reason }) => {
                            auto_aborted = true;
                            fails.push(format!(
                                "space `{space}` source `{}` move state is corrupt: {reason}",
                                rec.from.backend
                            ));
                        }
                        Err(err) => {
                            auto_aborted = true;
                            fails.push(format!(
                                "space `{space}` source `{}` could not be inspected for move `{}`: {err:?}",
                                rec.from.backend, rec.id
                            ));
                        }
                    }
                    if !auto_aborted {
                        if rec.state == MoveState::Copying {
                            fails.push(format!(
                                "space `{space}` is configured on `{configured}`, but move `{}` is still `copying`",
                                rec.id
                            ));
                        } else {
                            warns.push(format!(
                                "space `{space}` move `{}` is `verified` on `{configured}` and will switch on next open",
                                rec.id
                            ));
                        }
                    }
                }
                MoveState::Switched => {
                    warns.push(format!(
                        "space `{space}` move `{}` switched to `{configured}` with source `{}` retirement unfinished",
                        rec.id, rec.from.backend
                    ));
                }
                MoveState::Aborted => {
                    fails.push(format!(
                        "space `{space}` is configured on `{configured}`, whose move `{}` was aborted",
                        rec.id
                    ));
                }
                MoveState::Retired => {}
            }
        } else if st.empty {
            // Empty configured backend with no local move record: verify no other backend holds
            // authoritative move state or an active freeze targeting another backend.
            match super::reconcile::scan_other_backends_for_empty_target(
                workspace,
                &pg_hub,
                space,
                configured,
                &attest_key,
                &naming_key,
            ) {
                Ok(super::reconcile::EmptyTargetScan::FrozenTargetingUs {
                    source_backend,
                    source_store_id,
                    mark: fmark,
                }) => match effective_now_ms(workspace, &pg_hub, now_ms) {
                    Ok(eff_now) => match super::reconcile::try_abort_expired_target_freeze(
                        workspace,
                        &pg_hub,
                        space,
                        &source_backend,
                        configured,
                        &fmark.move_id,
                        source_store_id.as_deref(),
                        &fmark.frozen_at,
                        None,
                        &attest_key,
                        &naming_key,
                        eff_now,
                    ) {
                        Ok(true) => fails.push(format!(
                            "space `{space}` freeze for move `{}` on `{source_backend}` exceeded max_freeze_minutes ({}) before target prepare and was aborted",
                            fmark.move_id,
                            workspace.config().backends.max_freeze_minutes
                        )),
                        Ok(false) => fails.push(format!(
                            "space `{space}` is configured on `{configured}`, which is empty while `{source_backend}` is frozen for move `{}`",
                            fmark.move_id
                        )),
                        Err(err) => fails.push(format!(
                            "space `{space}` expired freeze for move `{}` on `{source_backend}` could not be aborted: {err:?}",
                            fmark.move_id
                        )),
                    },
                    Err(err) => {
                        fails.push(format!(
                            "space `{space}` authoritative clock unavailable while checking freeze expiry for move `{}` on `{source_backend}`: {err:?}",
                            fmark.move_id
                        ));
                    }
                },
                Ok(super::reconcile::EmptyTargetScan::AuthoritativeElsewhere {
                    reason, ..
                }) => {
                    fails.push(format!(
                        "space `{space}` is empty on `{configured}`, disagreeing with authoritative move state: {reason}"
                    ));
                }
                Ok(super::reconcile::EmptyTargetScan::Indeterminate { backend, reason }) => {
                    fails.push(format!(
                        "space `{space}` is empty on `{configured}` and candidate backend `{backend}` is unreachable: {reason}"
                    ));
                }
                Ok(super::reconcile::EmptyTargetScan::None) => {}
                Err(err) => {
                    fails.push(format!(
                        "space `{space}` empty-target check failed: {err:?}"
                    ));
                }
            }
        }

        // 4. Check other backends for unfinished retirements or switched moves disagreeing with config.
        let mut others: Vec<&str> = Vec::new();
        if configured != EMBEDDED_BACKEND {
            others.push(EMBEDDED_BACKEND);
        }
        for b in &workspace.config().backends.backends {
            if b.id != configured {
                others.push(b.id.as_str());
            }
        }
        for other in others {
            match inspect_backend_move_state(
                workspace,
                &pg_hub,
                space,
                other,
                &attest_key,
                &naming_key,
            ) {
                Ok(ost) => {
                    if let Some(rmark) = &ost.retired
                        && !rmark.completed
                    {
                        warns.push(format!(
                            "space `{space}` has an unfinished retirement on `{other}` for move `{}`",
                            rmark.move_id
                        ));
                    }
                    if let Some(orec) = &ost.latest_move
                        && orec.state == MoveState::Switched
                        && orec.to.backend == other
                    {
                        fails.push(format!(
                            "space `{space}` has a switched move `{}` on `{other}`, disagreeing with configured `{configured}`",
                            orec.id
                        ));
                    }
                }
                Err(MoveError::Corrupt { reason }) => {
                    fails.push(format!(
                        "space `{space}` move record on `{other}` failed verification: {reason}"
                    ));
                }
                Err(_) => {}
            }
        }
    }

    if !fails.is_empty() {
        Check::fail(
            SPACES_MOVES_CHECK,
            fails.join("; "),
            "Align spaces.<space>.backend in umbel.toml with the active backend or run `umbel call store-move-abort space=<space>`.",
        )
    } else if !warns.is_empty() {
        Check::warn(
            SPACES_MOVES_CHECK,
            warns.join("; "),
            "Open the space to finish pending retirement or complete/abort the move.",
        )
    } else {
        Check::pass(
            SPACES_MOVES_CHECK,
            "all space backends match their move records with no expired freezes or pending retirements",
        )
    }
}

#[cfg(all(test, feature = "store-embedded"))]
mod tests {
    use super::*;
    use crate::doctor::CheckStatus;

    #[test]
    fn standalone_move_check_does_not_initialize_keys() {
        let dir = tempfile::tempdir().unwrap();
        let text = "config_version = 10\n[principal]\nlocal_id = 'ada'\n[spaces.main]\n";
        let config = crate::workspace::ConfigFile::parse(text)
            .unwrap()
            .into_config(dir.path())
            .unwrap();
        std::fs::write(dir.path().join("umbel.toml"), text).unwrap();
        let check = check_spaces_moves_config(&config, dir.path(), 0, None);
        assert_eq!(check.status, CheckStatus::Pass);
        assert!(!Layout::new(dir.path()).keys_dir().exists());
    }

    #[test]
    fn standalone_move_check_fails_on_unopenable_marked_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let config = crate::workspace::ConfigFile::parse("config_version = 10\n[spaces.main]\n")
            .unwrap()
            .into_config(dir.path())
            .unwrap();
        let path = Layout::new(dir.path()).space_state_dir(&config.spaces[0].id);
        std::fs::create_dir_all(&path).unwrap();
        std::fs::write(
            path.join("frozen.json"),
            br#"{"moveId":"mv-1","targetBackend":"pg1","frozenAt":"2026-12-01T00:00:00.000Z"}"#,
        )
        .unwrap();
        let check = check_spaces_moves_config(&config, dir.path(), 0, None);
        assert_eq!(check.status, CheckStatus::Fail);
    }

    #[test]
    fn spaces_moves_doctor_reuses_workspace_connection_limit() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("umbel.toml"),
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[store]\nmax_connections = 1\nlock_timeout_ms = 100\n[spaces.main]\n",
        )
        .expect("write umbel.toml");
        let ws = Workspace::open(dir.path()).expect("open workspace");
        let space_dir = ws.layout().space_state_dir(&ws.config().spaces[0].id);
        std::fs::create_dir_all(&space_dir).expect("mkdir space_dir");
        // Write a syntactically valid embedded `frozen.json` so `spaces.moves` runs SQLite
        // inspection via `inspect_embedded_move_state_with_limit` on the shared ConnectionLimit.
        std::fs::write(
            space_dir.join("frozen.json"),
            br#"{"moveId":"mv-doc-limit","targetBackend":"pg1","frozenAt":"2026-12-01T00:00:00.000Z"}"#,
        )
        .expect("write frozen.json");

        assert!(
            any_embedded_move_marks(ws.config(), ws.root(), Some(&ws)),
            "doctor must detect embedded move marks"
        );

        // Hold the sole ConnectionLimit permit on the workspace: `check_spaces_moves_config` must
        // reuse `ws.connection_limit()` (hitting `Busy` -> Fail) rather than opening a fresh
        // unshared `Workspace::open(root)` that bypasses D204.
        let hold = ws.connection_limit().hold();
        let check_busy = check_spaces_moves_config(ws.config(), ws.root(), 0, Some(&ws));
        assert_eq!(
            check_busy.status,
            CheckStatus::Fail,
            "spaces.moves must fail busy instead of bypassing shared ConnectionLimit: {check_busy:?}"
        );
        assert!(
            check_busy.message.contains("busy"),
            "expected busy message while ConnectionLimit is saturated: {}",
            check_busy.message
        );
        drop(hold);

        // Once released, `spaces.moves` observes the freeze mark cleanly (Warn).
        let check_ok = check_spaces_moves_config(ws.config(), ws.root(), 0, Some(&ws));
        assert_eq!(
            check_ok.status,
            CheckStatus::Warn,
            "expected Warn for frozen space after releasing ConnectionLimit: {check_ok:?}"
        );

        // Also cover SQLite-only move evidence (no `frozen.json` / `move.json`) through
        // `backends::doctor_checks`: when the sole ConnectionLimit permit is held, `Busy` must NOT
        // silently omit `spaces.moves` — it must surface a failing busy `spaces.moves` check.
        std::fs::remove_file(space_dir.join("frozen.json")).expect("remove frozen.json");
        let store_dir = space_dir.join("store");
        std::fs::create_dir_all(&store_dir).expect("mkdir store");
        let conn =
            rusqlite::Connection::open(store_dir.join("store.sqlite3")).expect("open sqlite");
        conn.execute(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            [],
        )
        .expect("create meta");
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('store_id', 'mv:mv-doc-sqlite-only:abc')",
            [],
        )
        .expect("insert move-bound store_id");
        drop(conn);

        let hold = ws.connection_limit().hold();
        let busy_checks = crate::backends::doctor_checks(
            ws.config(),
            ws.root(),
            Ok(crate::workspace::CallLimits::default()),
            Some(0),
            None,
            None,
            Some(&ws),
        );
        let busy_moves = busy_checks
            .iter()
            .find(|c| c.id == SPACES_MOVES_CHECK)
            .expect("doctor_checks must NOT omit spaces.moves when SQLite probe hits Busy");
        assert_eq!(
            busy_moves.status,
            CheckStatus::Fail,
            "expected Fail when ConnectionLimit is saturated: {busy_moves:?}"
        );
        assert!(
            busy_moves.message.contains("busy"),
            "expected busy reason in spaces.moves: {}",
            busy_moves.message
        );
        drop(hold);

        let released_checks = crate::backends::doctor_checks(
            ws.config(),
            ws.root(),
            Ok(crate::workspace::CallLimits::default()),
            Some(0),
            None,
            None,
            Some(&ws),
        );
        let released_moves = released_checks
            .iter()
            .find(|c| c.id == SPACES_MOVES_CHECK)
            .expect("doctor_checks must report SQLite-only move binding after releasing limit");
        assert_eq!(
            released_moves.status,
            CheckStatus::Fail,
            "expected Fail for unverified SQLite move binding without [backends]: {released_moves:?}"
        );
        assert!(
            released_moves.message.contains("move binding"),
            "expected move-binding message after releasing limit: {}",
            released_moves.message
        );
    }
}
