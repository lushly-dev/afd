//! Cross-host abort serialization, orphan target discovery, and empty-target authority scans
//! for space moves (phase 6 specification, sections 6.3 and 7.2).

#[cfg(feature = "store-postgres")]
use std::path::Path;

#[cfg(feature = "store-postgres")]
use umbel_store::{FreezeMark, RetiredMark, StoreError};
#[cfg(feature = "store-postgres")]
use umbel_store_postgres::{SchemaName, insert_aborted_move_tombstone, space_lookup_bytes};
#[cfg(feature = "store-postgres")]
use zeroize::Zeroizing;

#[cfg(feature = "store-postgres")]
use super::ops::{
    inspect_backend_move_state, load_verified_move_record, map_backend_connect_err,
    persist_move_record_cas, resume_retire_on_backend, retire_backend_for_move,
    store_err_to_move_err, thaw_backend_for_move,
};
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
use super::reconcile::MoveError;
#[cfg(feature = "store-postgres")]
use super::record::{
    MOVE_RECORD_VERSION, MoveEnd, MoveHeads, MoveRecord, MoveState, format_utc_millis,
};
#[cfg(feature = "store-postgres")]
use crate::backends::postgres::PgBackendHub;
#[cfg(any(feature = "store-embedded", feature = "store-postgres"))]
use crate::workspace::{EMBEDDED_BACKEND, SpaceId, Workspace};

/// Return `true` if `path` exists OR its metadata cannot be read (e.g. `PermissionDenied` on an
/// unreadable `store/` or `index/` parent directory), failing closed so a PostgreSQL-only host
/// never mistakes inaccessible embedded data for an absent source (`#211`).
#[cfg(feature = "store-postgres")]
fn path_exists_or_inaccessible(path: &Path) -> bool {
    match std::fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// Whether local embedded space files (markers, SQLite databases, key file, or committed lexical
/// index) exist on disk or are inaccessible (used by PostgreSQL-only builds without
/// `store-embedded` to distinguish a cleanly absent embedded directory from unreadable local
/// move/data evidence, `#201`, `#211`).
#[cfg(feature = "store-postgres")]
pub(crate) fn local_embedded_space_has_files(dir: &Path) -> bool {
    let store_dir = dir.join("store");
    if path_exists_or_inaccessible(&dir.join("frozen.json"))
        || path_exists_or_inaccessible(&dir.join("move.json"))
        || path_exists_or_inaccessible(&dir.join("moved.json"))
        || path_exists_or_inaccessible(&store_dir.join("store.sqlite3"))
        || path_exists_or_inaccessible(&store_dir.join("memory.sqlite3"))
        || path_exists_or_inaccessible(&store_dir.join("memory.keys"))
    {
        return true;
    }
    let index_dir = dir.join("index");
    if path_exists_or_inaccessible(&index_dir.join("meta.json")) {
        return true;
    }
    match std::fs::read_dir(&index_dir) {
        Ok(entries) => {
            for entry in entries {
                match entry {
                    Ok(e) => {
                        if path_exists_or_inaccessible(&e.path().join("meta.json")) {
                            return true;
                        }
                    }
                    Err(_) => return true,
                }
            }
            false
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// Result of scanning all backends other than an empty configured backend for move evidence.
#[cfg(feature = "store-postgres")]
pub(crate) enum EmptyTargetScan {
    /// Another backend holds an active freeze targeting the configured backend.
    FrozenTargetingUs {
        source_backend: String,
        source_store_id: Option<String>,
        mark: FreezeMark,
    },
    /// Another backend holds authoritative completed/in-flight move state or live non-empty data.
    AuthoritativeElsewhere {
        move_id: Option<String>,
        reason: String,
    },
    /// At least one candidate backend could not be inspected; fail closed.
    Indeterminate { backend: String, reason: String },
    /// No other backend holds any conflicting move evidence.
    None,
}

/// Scan every backend other than `configured_backend` for:
/// 1. an active `FreezeMark` targeting `configured_backend` (premature switch to target),
/// 2. any move evidence establishing authority on another backend (completed `Retired` move record
///    targeting another backend, a non-aborted `RetiredMark` pointing elsewhere, or an active
///    `FreezeMark` / `Copying` / `Verified` / `Switched` move elsewhere), or
/// 3. an unreachable candidate backend (`Indeterminate`, failing closed).
#[cfg(feature = "store-postgres")]
pub(crate) fn scan_other_backends_for_empty_target(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    configured_backend: &str,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
) -> Result<EmptyTargetScan, MoveError> {
    scan_other_backends_for_empty_target_with_embedded_flag(
        workspace,
        pg_hub,
        space,
        configured_backend,
        attest_key,
        naming_key,
        cfg!(feature = "store-embedded"),
    )
}

#[cfg(feature = "store-postgres")]
pub(crate) fn scan_other_backends_for_empty_target_with_embedded_flag(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    configured_backend: &str,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    embedded_enabled: bool,
) -> Result<EmptyTargetScan, MoveError> {
    let mut candidates: Vec<&str> = Vec::new();
    if configured_backend != EMBEDDED_BACKEND {
        candidates.push(EMBEDDED_BACKEND);
    }
    for b in &workspace.config().backends.backends {
        if b.id != configured_backend {
            candidates.push(b.id.as_str());
        }
    }
    let mut first_elsewhere: Option<(String, Option<String>, String)> = None;
    let mut first_unavailable: Option<(String, String)> = None;
    for candidate in candidates {
        if !embedded_enabled && candidate == EMBEDDED_BACKEND {
            if !local_embedded_space_has_files(&workspace.layout().space_state_dir(space)) {
                continue;
            }
            if first_unavailable.is_none() {
                first_unavailable = Some((
                    EMBEDDED_BACKEND.to_owned(),
                    "built without store-embedded; cannot inspect local embedded space files"
                        .to_owned(),
                ));
            }
            continue;
        }
        match inspect_backend_move_state(
            workspace, pg_hub, space, candidate, attest_key, naming_key,
        ) {
            Ok(st) => {
                if let Some(fmark) = st.frozen {
                    if fmark.target_backend == configured_backend {
                        return Ok(EmptyTargetScan::FrozenTargetingUs {
                            source_backend: candidate.to_owned(),
                            source_store_id: st.store_id.clone(),
                            mark: fmark,
                        });
                    }
                    if first_elsewhere.is_none() {
                        first_elsewhere = Some((
                            candidate.to_owned(),
                            Some(fmark.move_id.clone()),
                            format!(
                                "space `{space}` is frozen on `{candidate}` moving to `{}`",
                                fmark.target_backend
                            ),
                        ));
                    }
                }
                if let Some(rec) = st.latest_move
                    && rec.space == space.as_str()
                    && rec.to.backend == candidate
                    && matches!(
                        rec.state,
                        MoveState::Copying
                            | MoveState::Verified
                            | MoveState::Switched
                            | MoveState::Retired
                    )
                    && first_elsewhere.is_none()
                {
                    first_elsewhere = Some((
                        candidate.to_owned(),
                        Some(rec.id.clone()),
                        format!(
                            "space `{space}` has authoritative `{}` move `{}` on `{candidate}`",
                            rec.state.as_str(),
                            rec.id
                        ),
                    ));
                }
                if let Some(rmark) = &st.retired
                    && !st.retired_aborted
                    && first_elsewhere.is_none()
                {
                    // Any non-aborted retirement on another backend — even one naming
                    // `configured_backend` when `configured_backend` is currently empty with no
                    // move record — proves the space moved and this empty schema cannot be served.
                    let detail = if rmark.target_backend == configured_backend {
                        format!(
                            "space `{space}` moved from `{candidate}` to `{configured_backend}` (move `{}`), \
                             but `{configured_backend}` is now empty and missing its move record",
                            rmark.move_id
                        )
                    } else {
                        format!(
                            "space `{space}` moved from `{candidate}` to `{}` (move `{}`)",
                            rmark.target_backend, rmark.move_id
                        )
                    };
                    first_elsewhere = Some((
                        rmark.target_backend.clone(),
                        Some(rmark.move_id.clone()),
                        detail,
                    ));
                }
                if !st.empty && st.retired.is_none() && first_elsewhere.is_none() {
                    // Another backend holds populated data for this space with no move record:
                    // refuse a premature configuration switch to an empty backend.
                    first_elsewhere = Some((
                        candidate.to_owned(),
                        None,
                        format!(
                            "space `{space}` already has live data on `{candidate}`; run `store-move` before switching to `{configured_backend}`"
                        ),
                    ));
                }
            }
            Err(MoveError::TargetUnavailable { backend, reason }) => {
                if first_unavailable.is_none() {
                    first_unavailable = Some((backend, reason));
                }
            }
            Err(MoveError::Store(StoreError::Unavailable { .. })) => {
                if first_unavailable.is_none() {
                    first_unavailable = Some((
                        candidate.to_owned(),
                        "candidate backend is unreachable".to_owned(),
                    ));
                }
            }
            Err(MoveError::Store(err @ StoreError::Invalid(_))) => {
                if first_unavailable.is_none() {
                    first_unavailable = Some((candidate.to_owned(), err.to_string()));
                }
            }
            Err(err) => return Err(err),
        }
    }
    if let Some((_, move_id, reason)) = first_elsewhere {
        return Ok(EmptyTargetScan::AuthoritativeElsewhere { move_id, reason });
    }
    if let Some((backend, reason)) = first_unavailable {
        return Ok(EmptyTargetScan::Indeterminate { backend, reason });
    }
    Ok(EmptyTargetScan::None)
}

/// Find an orphaned pre-switch (`copying` or `verified`) target on another backend whose
/// authenticated `MoveRecord` names `(space, from.backend == source_backend)` even after the
/// source freeze was already cleared (for example after a Phase C cleanup failure or cross-host
/// race).
#[cfg(feature = "store-postgres")]
pub(crate) fn find_orphaned_copying_target(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    source_backend: &str,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
) -> Result<Option<(String, MoveRecord)>, MoveError> {
    let mut candidates: Vec<&str> = Vec::new();
    if source_backend != EMBEDDED_BACKEND && cfg!(feature = "store-embedded") {
        candidates.push(EMBEDDED_BACKEND);
    }
    for b in &workspace.config().backends.backends {
        if b.id != source_backend {
            candidates.push(b.id.as_str());
        }
    }
    for candidate in candidates {
        let st = match inspect_backend_move_state(
            workspace, pg_hub, space, candidate, attest_key, naming_key,
        ) {
            Ok(st) => st,
            Err(MoveError::Corrupt { reason }) => return Err(MoveError::Corrupt { reason }),
            Err(_) => continue,
        };
        if let Some(rec) = st.latest_move
            && rec.space == space.as_str()
            && rec.from.backend == source_backend
            && rec.to.backend == candidate
        {
            let active_orphan = matches!(rec.state, MoveState::Copying | MoveState::Verified)
                && st.store_id.as_deref() == Some(rec.to.store_id.as_str());
            let unfinished_aborted = rec.state == MoveState::Aborted
                && rec.to.store_id != "aborted-before-prepare"
                && !st.retired.as_ref().is_some_and(|r| r.completed)
                && (st.store_id.as_deref() == Some(rec.to.store_id.as_str())
                    || st.retired.as_ref().is_some_and(|r| r.move_id == rec.id));
            if active_orphan || unfinished_aborted {
                return Ok(Some((candidate.to_owned(), rec)));
            }
        }
    }
    Ok(None)
}

/// Read-only peer-backend authority check for `store-restore` into an embedded space: refuses the
/// restore if any other configured backend is frozen targeting this space, authoritative
/// elsewhere, or unreachable (`Indeterminate`) — WITHOUT advancing, thawing, or mutating any move
/// record (D240).
#[cfg(feature = "store-embedded")]
pub(crate) fn check_peer_backends_not_moving_for_restore(
    workspace: &Workspace,
    #[cfg(feature = "store-postgres")] pg_hub: &PgBackendHub,
    space: &SpaceId,
) -> Result<(), MoveError> {
    let configured = workspace.config().backends.backend_of(space);
    let has_peer = workspace
        .config()
        .backends
        .backends
        .iter()
        .any(|b| b.id != configured);
    if !has_peer {
        return Ok(());
    }
    #[cfg(not(feature = "store-postgres"))]
    {
        if configured != EMBEDDED_BACKEND {
            return Err(MoveError::TargetUnavailable {
                backend: configured.to_owned(),
                reason: "this binary was built without `store-postgres`".to_owned(),
            });
        }
        Err(MoveError::TargetUnavailable {
            backend: configured.to_owned(),
            reason: "peer PostgreSQL backends cannot be verified without `store-postgres`"
                .to_owned(),
        })
    }
    #[cfg(feature = "store-postgres")]
    {
        let (keyring, _, _) = pg_hub.keyring().map_err(|err| match err {
            StoreError::Unavailable { .. } => MoveError::KeyringUnavailable {
                reason: err.to_string(),
            },
            other => MoveError::Store(other),
        })?;
        let naming_key = keyring
            .load_long_lived_key(umbel_store_postgres::NAMING_KEY)
            .map_err(super::ops::map_keyring_move_err)?;
        let attest_key = keyring
            .load_long_lived_key(umbel_store_postgres::ATTEST_KEY)
            .map_err(super::ops::map_keyring_move_err)?;
        match scan_other_backends_for_empty_target(
            workspace,
            pg_hub,
            space,
            configured,
            &attest_key,
            &naming_key,
        )? {
            EmptyTargetScan::None => Ok(()),
            EmptyTargetScan::FrozenTargetingUs { mark, .. } => Err(MoveError::Unsynced {
                move_id: Some(mark.move_id),
                reason: "source is frozen for a move that has not yet been copied or verified on this target"
                    .to_owned(),
            }),
            EmptyTargetScan::AuthoritativeElsewhere {
                move_id, reason, ..
            } => Err(MoveError::Unsynced { move_id, reason }),
            EmptyTargetScan::Indeterminate { backend, reason } => {
                Err(MoveError::TargetUnavailable { backend, reason })
            }
        }
    }
}

/// Verify that a `Switched` or `Retired` target backend still holds the live, unretired store
/// named by `rec` (`rec.space == space`, `rec.to.backend == target_backend`, and live
/// `store_id == rec.to.store_id`) BEFORE any recovery path destroys the frozen source.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn verify_live_switched_target(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    rec: &MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
) -> Result<(), MoveError> {
    if rec.space != space.as_str() || rec.to.backend != target_backend {
        return Err(MoveError::Corrupt {
            reason: format!(
                "switched move record `{}` names space `{}` / target `{}` instead of `{}` / `{}`",
                rec.id, rec.space, rec.to.backend, space, target_backend
            ),
        });
    }
    let t_state = inspect_backend_move_state(
        workspace,
        pg_hub,
        space,
        target_backend,
        attest_key,
        naming_key,
    )?;
    if t_state.retired.is_some() || t_state.store_id.as_deref() != Some(rec.to.store_id.as_str()) {
        return Err(MoveError::Corrupt {
            reason: format!(
                "switched move `{}` target `{target_backend}` no longer holds signed storeId `{}` (live `{:?}`, retired={})",
                rec.id,
                rec.to.store_id,
                t_state.store_id,
                t_state.retired.is_some()
            ),
        });
    }
    if target_backend == EMBEDDED_BACKEND {
        super::ops::verify_live_switched_embedded_target(workspace, space, &rec.to.store_id)?;
    }
    Ok(())
}

#[cfg(feature = "store-postgres")]
pub(crate) fn is_freeze_expired(
    workspace: &Workspace,
    frozen_at: &str,
    now_ms: i64,
) -> Result<bool, MoveError> {
    let Some(frozen_ms) = super::record::parse_rfc3339_ms(frozen_at) else {
        return Err(MoveError::Corrupt {
            reason: format!("freeze timestamp `{frozen_at}` is not valid RFC 3339"),
        });
    };
    let limit_ms = i64::try_from(workspace.config().backends.max_freeze_minutes)
        .unwrap_or(60)
        .saturating_mul(60_000);
    Ok(now_ms.saturating_sub(frozen_ms) >= limit_ms)
}

/// Shared expired-freeze auto-abort decision for target-side open (`Copying`, `Verified`, and
/// `EmptyTargetScan::FrozenTargetingUs`) and `spaces.moves` doctor so both commit the exact same
/// durable target abort/tombstone and thaw the frozen source whenever `max_freeze_minutes` has
/// elapsed.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn try_abort_expired_target_freeze(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    source_backend: &str,
    target_backend: &str,
    move_id: &str,
    source_store_id: Option<&str>,
    frozen_at: &str,
    target_record: Option<MoveRecord>,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    now_ms: i64,
) -> Result<bool, MoveError> {
    let effective_frozen_at = match &target_record {
        Some(rec) => {
            super::ops::verify_freeze_timestamp_matches(frozen_at, rec)?;
            rec.frozen_at.clone()
        }
        None => frozen_at.to_owned(),
    };
    if !is_freeze_expired(workspace, &effective_frozen_at, now_ms)? {
        return Ok(false);
    }
    let _ = abort_target_and_thaw_source(
        workspace,
        pg_hub,
        space,
        source_backend,
        target_backend,
        move_id,
        source_store_id,
        Some(&effective_frozen_at),
        target_record,
        attest_key,
        naming_key,
        now_ms,
    )?;
    Ok(true)
}

/// Outcome of aborting the target side of a move (`#285`, `#291`).
#[cfg(feature = "store-postgres")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TargetAbortDisposition {
    /// No target copy had been prepared yet (for example, an `aborted-before-prepare` tombstone
    /// or a freeze that crashed before creating the target store).
    NotPrepared,
    /// Target copy was retired (or had already finished retiring).
    Retired,
}

/// Result of [`abort_target_and_thaw_source`], separating target retirement disposition from
/// whether the source freeze mark was cleared.
#[cfg(feature = "store-postgres")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AbortOutcome {
    pub(crate) target: TargetAbortDisposition,
    pub(crate) source_thawed: bool,
}

#[cfg(feature = "store-postgres")]
impl AbortOutcome {
    pub(crate) fn target_retired(&self) -> bool {
        matches!(self.target, TargetAbortDisposition::Retired)
    }
}

/// Abort a pre-switch move (`copying` or `verified`, or a freeze before target prepare):
/// - When `target_rec` is `None` on a PostgreSQL target, atomically insert a signed `aborted`
///   tombstone row (`ON CONFLICT (move_id) DO NOTHING`) preserving `source_frozen_at` (`#268`) and
///   serialized across hosts by `PRIMARY KEY (move_id)` BEFORE thawing the source. If another host
///   already prepared or switched `move_id`, re-read the verified row and run the CAS abort /
///   concurrent-switch handler instead of thawing!
/// - When `target_rec` is `Some`, CAS `copying|verified -> aborted` first, retire target keys-first
///   bound to `rec.to.store_id`, and run guarded thaw bound to `(move_id, source_store_id)`.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn abort_target_and_thaw_source(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    source_backend: &str,
    target_backend: &str,
    move_id: &str,
    expected_source_store_id: Option<&str>,
    source_frozen_at: Option<&str>,
    mut target_rec: Option<MoveRecord>,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    now_ms: i64,
) -> Result<AbortOutcome, MoveError> {
    let mut target_disp = TargetAbortDisposition::NotPrepared;

    // Cross-host serialization for the no-record abort case (section 6.3, instances = "shared"):
    // commit an `aborted` tombstone on PostgreSQL targets before thawing so a concurrent host
    // preparing `move_id` hits the primary-key conflict and rolls back instead of creating a
    // verified target alongside a thawed writable source.
    if target_rec.is_none() {
        if target_backend == EMBEDDED_BACKEND {
            let t_state = inspect_backend_move_state(
                workspace,
                pg_hub,
                space,
                target_backend,
                attest_key,
                naming_key,
            )?;
            if let Some(rec) = t_state.latest_move
                && rec.id == move_id
            {
                target_rec = Some(rec);
            } else if let Some(t_ret) = t_state.retired
                && t_ret.move_id == move_id
            {
                // D240: always invoke `resume_retire_on_backend` for embedded targets (even when
                // `completed == true`) to establish the observer durability barrier and ensure
                // `move.json` is durably `retired` before thawing the source.
                let _ = resume_retire_on_backend(workspace, pg_hub, space, target_backend)?;
                target_disp = TargetAbortDisposition::Retired;
            }
        } else {
            let pool = pg_hub
                .pool_for(target_backend)
                .map_err(|err| map_backend_connect_err(target_backend, err))?;
            let schema = SchemaName::for_space(naming_key, space.as_str());
            let mut tombstone = MoveRecord {
                version: MOVE_RECORD_VERSION,
                id: move_id.to_owned(),
                space: space.as_str().to_owned(),
                from: MoveEnd {
                    backend: source_backend.to_owned(),
                    store_id: expected_source_store_id
                        .unwrap_or("aborted-before-prepare")
                        .to_owned(),
                },
                to: MoveEnd {
                    backend: target_backend.to_owned(),
                    store_id: "aborted-before-prepare".to_owned(),
                },
                digest: format!("sha256:{}", "0".repeat(64)),
                heads: MoveHeads {
                    documents: 0,
                    memory: 0,
                },
                state: MoveState::Aborted,
                frozen_at: source_frozen_at
                    .filter(|ts| {
                        super::record::is_utc_millis(ts)
                            && super::record::parse_rfc3339_ms(ts).is_some()
                    })
                    .map_or_else(|| format_utc_millis(now_ms), str::to_owned),
                copied_at: None,
                switched_at: None,
                retired_at: None,
                mac: String::new(),
            };
            let raw_mac = tombstone.sign(attest_key).map_err(store_err_to_move_err)?;
            let sl = space_lookup_bytes(naming_key, space.as_str());
            let stored = tombstone
                .to_pg_row(sl, raw_mac, now_ms)
                .map_err(store_err_to_move_err)?;
            let won = insert_aborted_move_tombstone(&pool, &schema, &stored)
                .map_err(|err| map_backend_connect_err(target_backend, err))?;
            if won {
                super::record::crash_point("abort-after-pg-tombstone");
                // Check whether a partial retire mark from an earlier crash still needs finishing.
                let t_state = inspect_backend_move_state(
                    workspace,
                    pg_hub,
                    space,
                    target_backend,
                    attest_key,
                    naming_key,
                )?;
                if t_state
                    .store_id
                    .as_deref()
                    .and_then(umbel_store_postgres::parse_move_bound_store_id)
                    == Some(move_id)
                {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "target `{target_backend}` live store `{:?}` is bound to move `{move_id}` despite fresh `aborted-before-prepare` tombstone",
                            t_state.store_id
                        ),
                    });
                }
                if let Some(t_ret) = t_state.retired
                    && t_ret.move_id == move_id
                {
                    if !t_ret.completed {
                        let _ = resume_retire_on_backend(workspace, pg_hub, space, target_backend)?;
                    }
                    target_disp = TargetAbortDisposition::Retired;
                }
            } else {
                // Another host ALREADY inserted a row for `move_id` (copying/verified/switched/
                // retired/aborted): re-read and run the exact `Some(rec)` CAS / switch path!
                let fresh = load_verified_move_record(
                    workspace,
                    pg_hub,
                    space,
                    target_backend,
                    move_id,
                    attest_key,
                    naming_key,
                )?;
                let Some(fresh_rec) = fresh else {
                    return Err(MoveError::Store(StoreError::Busy));
                };
                target_rec = Some(fresh_rec);
            }
        }
    }

    let source_sid_from_rec = target_rec.as_ref().map(|r| r.from.store_id.clone());
    let thaw_store_id = expected_source_store_id.or(source_sid_from_rec.as_deref());

    if let Some(mut rec) = target_rec {
        if matches!(rec.state, MoveState::Switched | MoveState::Retired) {
            return handle_concurrent_switch_during_abort(
                workspace,
                pg_hub,
                space,
                source_backend,
                target_backend,
                &mut rec,
                attest_key,
                naming_key,
                now_ms,
            );
        }
        // A no-prepare tombstone row has `to.store_id == "aborted-before-prepare"` and must NOT
        // be honored if the target store's live head is already bound to `mv:<move_id>:*` (`#251`).
        // Re-check live target state before thawing the source so a lost move row + tombstone can
        // never thaw a stale source alongside a prepared/switched target.
        if rec.state == MoveState::Aborted && rec.to.store_id == "aborted-before-prepare" {
            let t_state = inspect_backend_move_state(
                workspace,
                pg_hub,
                space,
                target_backend,
                attest_key,
                naming_key,
            )?;
            if t_state
                .store_id
                .as_deref()
                .and_then(umbel_store_postgres::parse_move_bound_store_id)
                == Some(move_id)
            {
                return Err(MoveError::Corrupt {
                    reason: format!(
                        "target `{target_backend}` live store `{:?}` is bound to move `{move_id}` despite `aborted-before-prepare` tombstone",
                        t_state.store_id
                    ),
                });
            }
            let source_thawed = thaw_backend_for_move(
                workspace,
                pg_hub,
                space,
                source_backend,
                move_id,
                thaw_store_id,
            )?;
            return Ok(AbortOutcome {
                target: TargetAbortDisposition::NotPrepared,
                source_thawed,
            });
        }
        if rec.state != MoveState::Aborted {
            rec.state = MoveState::Aborted;
            rec.switched_at = None;
            rec.retired_at = None;
            match persist_move_record_cas(
                workspace,
                pg_hub,
                space,
                target_backend,
                &[MoveState::Copying, MoveState::Verified],
                &mut rec,
                attest_key,
                naming_key,
                now_ms,
            ) {
                Ok(()) => {}
                Err(MoveError::Store(StoreError::Busy)) => {
                    if let Some(mut fresh) = load_verified_move_record(
                        workspace,
                        pg_hub,
                        space,
                        target_backend,
                        move_id,
                        attest_key,
                        naming_key,
                    )? {
                        if matches!(fresh.state, MoveState::Switched | MoveState::Retired) {
                            return handle_concurrent_switch_during_abort(
                                workspace,
                                pg_hub,
                                space,
                                source_backend,
                                target_backend,
                                &mut fresh,
                                attest_key,
                                naming_key,
                                now_ms,
                            );
                        }
                        if fresh.state != MoveState::Aborted {
                            return Err(MoveError::Store(StoreError::Busy));
                        }
                        rec = fresh;
                    } else {
                        return Err(MoveError::Store(StoreError::Busy));
                    }
                }
                Err(MoveError::Moved { .. }) => {}
                Err(err) => return Err(err),
            }
        }
        let rmark = RetiredMark {
            move_id: move_id.to_owned(),
            target_backend: source_backend.to_owned(),
            retired_at: format_utc_millis(now_ms),
            completed: false,
        };
        match retire_backend_for_move(
            workspace,
            pg_hub,
            space,
            target_backend,
            rmark,
            Some(&rec.to.store_id),
            true,
            Some(&rec),
        ) {
            Ok(()) => {
                target_disp = TargetAbortDisposition::Retired;
            }
            Err(MoveError::Store(StoreError::Busy)) => {
                let t_state = inspect_backend_move_state(
                    workspace,
                    pg_hub,
                    space,
                    target_backend,
                    attest_key,
                    naming_key,
                )?;
                if let Some(r) = t_state.retired.as_ref().filter(|r| r.move_id == move_id)
                    && r.completed
                {
                    if target_backend == EMBEDDED_BACKEND {
                        let _ = resume_retire_on_backend(workspace, pg_hub, space, target_backend)?;
                    }
                    target_disp = TargetAbortDisposition::Retired;
                } else {
                    // D240: do not thaw the source until the target's `move.json` is durably
                    // `retired` (keys destroyed and durability barrier passed).
                    return Err(MoveError::Store(StoreError::Busy));
                }
            }
            Err(err) => return Err(err),
        }
    }

    let source_thawed = thaw_backend_for_move(
        workspace,
        pg_hub,
        space,
        source_backend,
        move_id,
        thaw_store_id,
    )?;
    Ok(AbortOutcome {
        target: target_disp,
        source_thawed,
    })
}

#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn handle_concurrent_switch_during_abort(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    source_backend: &str,
    target_backend: &str,
    rec: &mut MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    now_ms: i64,
) -> Result<AbortOutcome, MoveError> {
    verify_live_switched_target(
        workspace,
        pg_hub,
        space,
        target_backend,
        rec,
        attest_key,
        naming_key,
    )?;
    let rmark = RetiredMark {
        move_id: rec.id.clone(),
        target_backend: target_backend.to_owned(),
        retired_at: format_utc_millis(now_ms),
        completed: false,
    };
    retire_backend_for_move(
        workspace,
        pg_hub,
        space,
        source_backend,
        rmark,
        Some(&rec.from.store_id),
        false,
        Some(rec),
    )?;
    super::reconcile::complete_target_retired_cas(
        workspace,
        pg_hub,
        space,
        target_backend,
        rec,
        attest_key,
        naming_key,
        now_ms,
        "doctor move recovery",
    );
    Err(MoveError::Moved {
        to: target_backend.to_owned(),
        move_id: Some(rec.id.clone()),
    })
}

/// Complete retirement of the source backend for a `Switched` move record and advance the target's
/// move record to `Retired`.
///
/// - If the old source backend is temporarily unreachable, leaves the record in `Switched` so the
///   new target can still serve while `spaces.moves` warns and the next open retries.
/// - If retirement returns `Busy` AFTER the source already durably recorded the matching
///   retirement mark (for example, an old embedded snapshot in another process still holding
///   `handle.lock` during physical cleanup, `#199`), leaves the record in `Switched` (or advances
///   to `Retired` if another process already finished cleanup) and serves the switched target so
///   an old snapshot cannot keep the switched target unavailable.
/// - If retirement returns `Busy` WITHOUT a matching durable retirement mark on the source (for
///   example, an `expected_store_id` mismatch), fails closed with `StoreError::Busy`.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn finish_source_retire_for_switched(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    rec: &mut MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    now_ms: i64,
) -> Result<(), MoveError> {
    let source_backend = rec.from.backend.as_str();
    let rmark = RetiredMark {
        move_id: rec.id.clone(),
        target_backend: target_backend.to_owned(),
        retired_at: format_utc_millis(now_ms),
        completed: false,
    };
    let advance_to_retired = |rec: &mut MoveRecord| -> Result<(), MoveError> {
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
            Ok(()) => Ok(()),
            Err(MoveError::Store(StoreError::Busy)) => {
                // Another instance may have already advanced `Switched -> Retired`.
                if let Ok(Some(fresh)) = load_verified_move_record(
                    workspace,
                    pg_hub,
                    space,
                    target_backend,
                    &rec.id,
                    attest_key,
                    naming_key,
                ) && fresh.state == MoveState::Retired
                {
                    return Ok(());
                }
                Err(MoveError::Store(StoreError::Busy))
            }
            Err(err) => Err(err),
        }
    };
    match retire_backend_for_move(
        workspace,
        pg_hub,
        space,
        source_backend,
        rmark,
        Some(&rec.from.store_id),
        false,
        Some(rec),
    ) {
        Ok(()) => advance_to_retired(rec),
        Err(MoveError::TargetUnavailable { .. })
        | Err(MoveError::Store(StoreError::Unavailable { .. })) => {
            // Target is already switched; keep serving target while old source is unreachable.
            Ok(())
        }
        Err(MoveError::Store(StoreError::Busy)) => {
            // Distinguish post-mark physical cleanup contention (e.g. an old embedded snapshot
            // holding `handle.lock` after `meta.move_retired` + `moved.json` were durably
            // committed) from an identity mismatch (`expected_store_id` disagreement).
            if let Ok(src_state) = inspect_backend_move_state(
                workspace,
                pg_hub,
                space,
                source_backend,
                attest_key,
                naming_key,
            ) && let Some(rm) = src_state.retired
                && !src_state.retired_aborted
                && rm.move_id == rec.id
                && rm.target_backend == target_backend
            {
                if rm.completed {
                    let _ = advance_to_retired(rec);
                }
                return Ok(());
            }
            Err(MoveError::Store(StoreError::Busy))
        }
        Err(err) => Err(err),
    }
}

#[cfg(all(test, feature = "store-postgres"))]
mod tests {
    use super::*;

    /// `#201`: PostgreSQL-only embedded presence probe must detect BOTH `store/memory.keys` and
    /// committed lexical index `meta.json` under `index/`, while treating cleanly absent
    /// directories as absent.
    #[test]
    fn pg_only_embedded_probe_detects_keys_and_committed_lexical_index() {
        let empty = tempfile::tempdir().expect("tempdir");
        assert!(!local_embedded_space_has_files(empty.path()));
        // Non-content host files alone (events/cursors/empty index dir) remain absent.
        std::fs::create_dir_all(empty.path().join("index")).unwrap();
        std::fs::write(empty.path().join("events.jsonl"), b"").unwrap();
        assert!(!local_embedded_space_has_files(empty.path()));

        // A directory with ONLY `store/memory.keys` is occupied -> must probe `true`.
        let with_keys = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(with_keys.path().join("store")).unwrap();
        std::fs::write(with_keys.path().join("store/memory.keys"), b"keyfile").unwrap();
        assert!(
            local_embedded_space_has_files(with_keys.path()),
            "store/memory.keys alone must mark embedded dir as present (#201)"
        );

        // A directory with ONLY a committed lexical index (`index/v2/meta.json`) is occupied ->
        // must probe `true`.
        let with_index = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(with_index.path().join("index/v2")).unwrap();
        std::fs::write(with_index.path().join("index/v2/meta.json"), b"{}").unwrap();
        assert!(
            local_embedded_space_has_files(with_index.path()),
            "committed lexical index meta.json alone must mark embedded dir as present (#201)"
        );
    }

    /// `#201`: When `embedded_enabled == false` (PostgreSQL-only build), scanning other backends
    /// for an empty configured PostgreSQL target MUST return `Indeterminate` if the local embedded
    /// space directory contains `store/memory.keys` or a committed lexical index.
    #[test]
    fn pg_only_empty_target_scan_returns_indeterminate_for_keys_or_lexical_index() {
        for rel in ["store/memory.keys", "index/v2/meta.json"] {
            let td = tempfile::tempdir().expect("tempdir");
            let pw = td.path().join("pg.pw");
            let ca = td.path().join("ca.pem");
            std::fs::write(&pw, "dummy\n").unwrap();
            std::fs::write(&ca, "dummy\n").unwrap();
            std::fs::write(
                td.path().join("umbel.toml"),
                format!(
                    r#"config_version = 9
default_space = "main"

[spaces.main]
backend = "pg1"

[backends.pg1]
kind = "postgres"
host = "127.0.0.1"
port = 1
database = "umbel"
user = "umbel"
password_file = {}
admin_user = "umbel_admin"
admin_password_file = {}
ca_file = {}

[keyring]
kind = "files"
"#,
                    serde_json::to_string(&pw.display().to_string()).unwrap(),
                    serde_json::to_string(&pw.display().to_string()).unwrap(),
                    serde_json::to_string(&ca.display().to_string()).unwrap(),
                ),
            )
            .unwrap();
            let ws = Workspace::open(td.path()).expect("open workspace");
            let space = SpaceId::parse("main").expect("space id");
            let file_path = ws.layout().space_state_dir(&space).join(rel);
            std::fs::create_dir_all(file_path.parent().unwrap()).unwrap();
            std::fs::write(&file_path, b"occupied").unwrap();
            let pg_hub = PgBackendHub::new(std::sync::Arc::new(ws.clone()));
            let scan = scan_other_backends_for_empty_target_with_embedded_flag(
                &ws,
                &pg_hub,
                &space,
                "pg1",
                &[0x11; 32],
                &Zeroizing::new([0x22; 32]),
                false,
            )
            .expect("scan");
            assert!(
                matches!(scan, EmptyTargetScan::Indeterminate { ref backend, .. } if backend == EMBEDDED_BACKEND),
                "PG-only scan with `{rel}` MUST return Indeterminate for embedded (#201)"
            );
        }
    }

    /// `#211`: On Unix, an unreadable (`chmod 000`) populated `store/` directory with no `index/`
    /// must NOT be mistaken for an absent embedded space; `local_embedded_space_has_files` must
    /// fail closed (`true`) so PostgreSQL-only hosts return `EmptyTargetScan::Indeterminate`.
    #[cfg(unix)]
    #[test]
    fn pg_only_embedded_probe_treats_unreadable_store_dir_as_indeterminate() {
        use std::os::unix::fs::PermissionsExt as _;

        // Skip only if running as root (UID 0 bypasses DAC `0o000` checks).
        if std::env::var("USER").ok().as_deref() == Some("root") {
            return;
        }
        let td = tempfile::tempdir().expect("tempdir");
        let pw = td.path().join("pg.pw");
        let ca = td.path().join("ca.pem");
        std::fs::write(&pw, "dummy\n").unwrap();
        std::fs::write(&ca, "dummy\n").unwrap();
        std::fs::write(
            td.path().join("umbel.toml"),
            format!(
                r#"config_version = 9
default_space = "main"

[spaces.main]
backend = "pg1"

[backends.pg1]
kind = "postgres"
host = "127.0.0.1"
port = 1
database = "umbel"
user = "umbel"
password_file = {}
admin_user = "umbel_admin"
admin_password_file = {}
ca_file = {}

[keyring]
kind = "files"
"#,
                serde_json::to_string(&pw.display().to_string()).unwrap(),
                serde_json::to_string(&pw.display().to_string()).unwrap(),
                serde_json::to_string(&ca.display().to_string()).unwrap(),
            ),
        )
        .unwrap();
        let ws = Workspace::open(td.path()).expect("open workspace");
        let space = SpaceId::parse("main").expect("space id");
        let space_dir = ws.layout().space_state_dir(&space);
        let store_dir = space_dir.join("store");
        std::fs::create_dir_all(&store_dir).unwrap();
        std::fs::write(store_dir.join("store.sqlite3"), b"occupied").unwrap();

        struct RestoreMode(std::path::PathBuf);
        impl Drop for RestoreMode {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
            }
        }
        std::fs::set_permissions(&store_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
        let _restore = RestoreMode(store_dir.clone());

        // Confirm `store/` is truly unreadable for this UID before asserting.
        if std::fs::symlink_metadata(store_dir.join("store.sqlite3")).is_ok() {
            return;
        }
        assert!(
            local_embedded_space_has_files(&space_dir),
            "inaccessible store/ directory MUST probe as present (#211)"
        );
        let pg_hub = PgBackendHub::new(std::sync::Arc::new(ws.clone()));
        let scan = scan_other_backends_for_empty_target_with_embedded_flag(
            &ws,
            &pg_hub,
            &space,
            "pg1",
            &[0x11; 32],
            &Zeroizing::new([0x22; 32]),
            false,
        )
        .expect("scan");
        assert!(
            matches!(scan, EmptyTargetScan::Indeterminate { ref backend, .. } if backend == EMBEDDED_BACKEND),
            "PG-only scan with unreadable store/ MUST return Indeterminate (#211)"
        );
    }

    #[cfg(feature = "store-postgres")]
    #[test]
    fn pg_only_build_treats_absent_local_embedded_as_clean_none() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("umbel.toml"),
            r#"config_version = 9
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

[keyring]
kind = "files"
"#,
        )
        .expect("write umbel.toml");
        let workspace = Workspace::open(dir.path()).expect("open workspace");
        let pg_hub = PgBackendHub::new(std::sync::Arc::new(workspace.clone()));
        let space = SpaceId::parse("main").expect("space id");
        let attest = [0x11u8; 32];
        let naming = Zeroizing::new([0x22u8; 32]);

        let absent = scan_other_backends_for_empty_target_with_embedded_flag(
            &workspace, &pg_hub, &space, "pg1", &attest, &naming, false,
        )
        .expect("find_frozen_source_targeting with absent embedded dir");
        assert!(
            matches!(absent, EmptyTargetScan::None),
            "expected EmptyTargetScan::None for clean PG-only workspace"
        );

        let space_dir = workspace.layout().space_state_dir(&space);
        std::fs::create_dir_all(&space_dir).expect("create space dir");
        std::fs::write(space_dir.join("frozen.json"), b"{}").expect("write frozen.json");
        let present = scan_other_backends_for_empty_target_with_embedded_flag(
            &workspace, &pg_hub, &space, "pg1", &attest, &naming, false,
        )
        .expect("find_frozen_source_targeting with local frozen.json");
        assert!(
            matches!(
                present,
                EmptyTargetScan::Indeterminate { ref backend, .. } if backend == EMBEDDED_BACKEND
            ),
            "expected EmptyTargetScan::Indeterminate when local embedded files exist"
        );
    }
}
