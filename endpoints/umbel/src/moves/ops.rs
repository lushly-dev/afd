//! Low-level backend inspection, CAS record persistence, verification, retirement, and thaw
//! operations shared by `store-move`, `store-move-abort`, open-time reconciliation, and
//! `spaces.moves` (phase 6 specification, section 6.3).

#[cfg(not(feature = "store-postgres"))]
use umbel_store::StoreError;
#[cfg(feature = "store-postgres")]
use umbel_store::{FreezeMark, RetiredMark, StoreAdmin, StoreError};

#[cfg(feature = "store-postgres")]
use umbel_store_postgres::{
    MoveCasAction, MoveCasClock, MoveRowAuth, PgMoveDigestMode, PgSpaceAdmin, SchemaName,
    compute_pg_move_content_digest, inspect_pg_space_move_marks, parse_move_bound_store_id,
    pg_server_time_ms, retire_pg_space_checked, space_lookup_bytes, thaw_pg_space_checked,
    transition_move_record_cas_checked,
};
#[cfg(feature = "store-postgres")]
use zeroize::Zeroizing;

#[cfg(feature = "store-postgres")]
use super::reconcile::MoveError;
#[cfg(not(feature = "store-postgres"))]
use super::reconcile::MoveError;
#[cfg(feature = "store-postgres")]
use super::record::{MoveRecord, MoveState, format_utc_millis};
#[cfg(feature = "store-postgres")]
use crate::backends::postgres::{PgBackendHub, map_keyring_unavailable};
#[cfg(feature = "store-postgres")]
use crate::store::codes;
#[cfg(feature = "store-postgres")]
use crate::workspace::{EMBEDDED_BACKEND, Instances, SpaceId, Workspace};

/// Raw `(record_json, state, mac, space_lookup)` tuple for warm-host PG move-record validation.
#[cfg(feature = "store-postgres")]
pub(crate) type RawPgBoundRecord = (Vec<u8>, String, Vec<u8>, Vec<u8>);

/// Snapshot of durable move marks on one backend for one space.
#[cfg(feature = "store-postgres")]
#[derive(Debug, Clone)]
pub(crate) struct BackendMoveInspection {
    pub(crate) frozen: Option<FreezeMark>,
    pub(crate) retired: Option<RetiredMark>,
    /// Whether `retired` specifically marks an aborted move target (survives `store.sqlite3`
    /// deletion on embedded via `move.json`'s `aborted: true` flag).
    pub(crate) retired_aborted: bool,
    pub(crate) latest_move: Option<MoveRecord>,
    pub(crate) store_id: Option<String>,
    pub(crate) empty: bool,
    /// Raw `meta.move_record` string observed on embedded (for warm-host cache validation).
    pub(crate) raw_embedded_record: Option<String>,
    /// Raw `(record_json, state, mac, space_lookup)` of the bound PG `umbel_meta.moves` row (for
    /// warm-host cache validation).
    pub(crate) raw_pg_bound_record: Option<RawPgBoundRecord>,
}

/// Resolve the authoritative clock for move decisions: under `deployment.instances = "shared"`,
/// ALWAYS query PostgreSQL's `clock_timestamp()` from the configured `deployment.state` backend
/// (section 5.4) so every shared freeze decision uses one authoritative clock and propagates
/// unavailability; under `single`, use the host clock.
#[cfg(feature = "store-postgres")]
pub(crate) fn effective_now_ms(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    host_now_ms: i64,
) -> Result<i64, MoveError> {
    if workspace.config().backends.instances != Instances::Shared {
        return Ok(host_now_ms);
    }
    let Some(state_backend) = workspace.config().backends.state.as_deref() else {
        return Err(MoveError::TargetUnavailable {
            backend: "state".to_owned(),
            reason: "deployment.state backend is required for shared freeze clock decisions"
                .to_owned(),
        });
    };
    let pool = pg_hub
        .pool_for(state_backend)
        .map_err(|err| map_backend_connect_err(state_backend, err))?;
    pg_server_time_ms(&pool).map_err(|err| map_backend_connect_err(state_backend, err))
}

/// Inspect durable move marks and verify move records against the live store identity on
/// `backend_id` for `space`.
///
/// - On PostgreSQL, verifies every `umbel_meta.moves` row for `space_lookup` and, whenever
///   `<schema>.head.store_id` is move-bound (`mv:<move_id>:<rand>`), requires that exact row to
///   exist (fetched by primary key independently of `space_lookup`), pass MAC/column checks, and
///   match `to.storeId == head.store_id`. Records from older `store_id`s are never selected over
///   the live store identity.
/// - On embedded, verifies `meta.move_record` MAC and requires it to exist and match whenever
///   `meta.store_id` is move-bound (`mv:<move_id>:<rand>`).
#[cfg(feature = "store-postgres")]
pub(crate) fn inspect_backend_move_state(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
) -> Result<BackendMoveInspection, MoveError> {
    if backend_id == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let space_dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let st = umbel_store_embedded::inspect_embedded_move_state_with_limit(
                &space_dir,
                opts,
                Some(workspace.connection_limit()),
            )
            .map_err(store_err_to_move_err)?;
            let latest_move = match &st.move_record_json {
                Some(raw) => Some(
                    MoveRecord::parse_and_verify(raw.as_bytes(), None, attest_key)
                        .map_err(store_err_to_move_err)?,
                ),
                None => None,
            };
            if let Some(retired_mark) = st.retired.as_ref() {
                // D240: branch on retirement disposition before checking live target binding, so
                // an embedded space previously moved in under move A (`mv:<A>:*`) and later
                // retired as the source of move B authenticates against B's `from.storeId`
                // instead of failing the target-only `to.storeId` check.
                if let Some(rec) = latest_move.as_ref() {
                    if rec.space != space.as_str() || rec.id != retired_mark.move_id {
                        return Err(MoveError::Corrupt {
                            reason: format!(
                                "embedded move.json retirement `{}` disagrees with signed move record `{}` (space `{}`)",
                                retired_mark.move_id, rec.id, rec.space
                            ),
                        });
                    }
                    if st.retired_aborted {
                        if rec.state != MoveState::Aborted
                            || rec.to.backend != EMBEDDED_BACKEND
                            || st
                                .store_id
                                .as_deref()
                                .is_some_and(|sid| rec.to.store_id != sid)
                        {
                            return Err(MoveError::Corrupt {
                                reason: format!(
                                    "embedded aborted move.json `{}` disagrees with signed target record `{}` (`{}` / `{}`)",
                                    retired_mark.move_id, rec.id, rec.to.backend, rec.to.store_id
                                ),
                            });
                        }
                    } else if !matches!(rec.state, MoveState::Switched | MoveState::Retired)
                        || rec.from.backend != EMBEDDED_BACKEND
                        || rec.to.backend != retired_mark.target_backend
                        || st
                            .store_id
                            .as_deref()
                            .is_some_and(|sid| rec.from.store_id != sid)
                    {
                        return Err(MoveError::Corrupt {
                            reason: format!(
                                "embedded source retirement move.json `{}` disagrees with signed move record `{}` (`{}` -> `{}`, from.storeId `{}`)",
                                retired_mark.move_id,
                                rec.id,
                                rec.from.backend,
                                rec.to.backend,
                                rec.from.store_id
                            ),
                        });
                    }
                }
            } else if let Some(live_sid) = st.store_id.as_deref()
                && let Some(bound_move_id) = parse_move_bound_store_id(live_sid)
            {
                let Some(rec) = latest_move.as_ref() else {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "embedded target store `{live_sid}` is bound to move `{bound_move_id}` but move.json moveRecord is missing"
                        ),
                    });
                };
                if rec.id != bound_move_id
                    || rec.to.backend != EMBEDDED_BACKEND
                    || rec.to.store_id != live_sid
                {
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "embedded target store `{live_sid}` disagrees with move.json move record `{}` (`{}` / `{}`)",
                            rec.id, rec.to.backend, rec.to.store_id
                        ),
                    });
                }
            }
            return Ok(BackendMoveInspection {
                frozen: st.frozen,
                retired: st.retired,
                retired_aborted: st.retired_aborted,
                latest_move,
                store_id: st.store_id,
                empty: st.empty,
                raw_embedded_record: st.move_record_json,
                raw_pg_bound_record: None,
            });
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let dir = workspace.layout().space_state_dir(space);
            if !super::reconcile::local_embedded_space_has_files(&dir) {
                return Ok(BackendMoveInspection {
                    frozen: None,
                    retired: None,
                    retired_aborted: false,
                    latest_move: None,
                    store_id: None,
                    empty: true,
                    raw_embedded_record: None,
                    raw_pg_bound_record: None,
                });
            }
            return Err(MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }));
        }
    }

    let pool = pg_hub
        .pool_for(backend_id)
        .map_err(|err| map_backend_connect_err(backend_id, err))?;
    let schema = SchemaName::for_space(naming_key, space.as_str());
    let marks =
        inspect_pg_space_move_marks(&pool, Zeroizing::new(**naming_key), space.as_str(), &schema)
            .map_err(|err| map_backend_connect_err(backend_id, err))?;
    let sl = space_lookup_bytes(naming_key, space.as_str());

    let live_store_id = marks.head.as_ref().map(|h| h.store_id.clone());

    // Always verify MAC and plain columns on every row returned for this space so tampered rows
    // never go undetected.
    let mut active_moves: Vec<MoveRecord> = Vec::new();
    let mut matching_terminal: Option<MoveRecord> = None;
    for row in &marks.moves {
        let verified = MoveRecord::verify_pg_row(row, space.as_str(), &sl, attest_key)
            .map_err(store_err_to_move_err)?;
        match verified.state {
            MoveState::Copying | MoveState::Verified | MoveState::Switched => {
                active_moves.push(verified);
            }
            MoveState::Retired | MoveState::Aborted => {
                if live_store_id.as_deref() == Some(verified.to.store_id.as_str())
                    && matching_terminal.is_none()
                {
                    matching_terminal = Some(verified);
                }
            }
        }
    }

    if active_moves.len() > 1 {
        return Err(MoveError::Corrupt {
            reason: format!(
                "multiple active move records exist for space `{space}` on `{backend_id}`"
            ),
        });
    }
    let active_move = active_moves.into_iter().next();

    let raw_pg_bound_record = marks.bound_move.as_ref().map(|row| {
        (
            row.record_json.clone(),
            row.state.clone(),
            row.mac.clone(),
            row.space_lookup.clone(),
        )
    });

    let latest_move = if let Some(live_sid) = live_store_id.as_deref()
        && let Some(bound_move_id) = parse_move_bound_store_id(live_sid)
    {
        // Target store is durably bound to `bound_move_id`: require that exact PK row to exist,
        // pass MAC + space_lookup + state verification, and match `live_sid`.
        let Some(bound_row) = marks.bound_move.as_ref() else {
            return Err(MoveError::Corrupt {
                reason: format!(
                    "PostgreSQL store `{live_sid}` on `{backend_id}` is bound to move `{bound_move_id}` but its umbel_meta.moves row is missing"
                ),
            });
        };
        let verified = MoveRecord::verify_pg_row(bound_row, space.as_str(), &sl, attest_key)
            .map_err(store_err_to_move_err)?;
        if verified.id != bound_move_id || verified.to.store_id != live_sid {
            return Err(MoveError::Corrupt {
                reason: format!(
                    "PostgreSQL store `{live_sid}` on `{backend_id}` disagrees with bound move record `{}` (`{}`)",
                    verified.id, verified.to.store_id
                ),
            });
        }
        if let Some(other_active) = active_move
            && other_active.id != verified.id
        {
            return Err(MoveError::Corrupt {
                reason: format!(
                    "conflicting active move `{}` exists alongside bound move `{}` on `{backend_id}`",
                    other_active.id, verified.id
                ),
            });
        }
        Some(verified)
    } else if let Some(active) = active_move {
        Some(active)
    } else {
        matching_terminal
    };

    let (frozen, retired, store_id) = match marks.head {
        Some(head) => {
            let frozen = match (head.frozen_move_id, head.frozen_target, head.frozen_at) {
                (Some(move_id), Some(target_backend), Some(at_ms)) => Some(FreezeMark {
                    move_id,
                    target_backend,
                    frozen_at: format_utc_millis(at_ms),
                }),
                (None, None, None) => None,
                _ => {
                    return Err(MoveError::Corrupt {
                        reason: "partial frozen columns in PostgreSQL head row".to_owned(),
                    });
                }
            };
            let retired = match (head.retired_move_id, head.retired_target, head.retired_at) {
                (Some(move_id), Some(target_backend), Some(at_ms)) => Some(RetiredMark {
                    move_id,
                    target_backend,
                    retired_at: format_utc_millis(at_ms),
                    completed: head.retired_complete,
                }),
                (None, None, None) => None,
                _ => {
                    return Err(MoveError::Corrupt {
                        reason: "partial retired columns in PostgreSQL head row".to_owned(),
                    });
                }
            };
            (frozen, retired, Some(head.store_id))
        }
        None => (None, None, None),
    };

    let retired_aborted = retired.as_ref().is_some_and(|rmark| {
        latest_move.as_ref().is_some_and(|rec| {
            rec.id == rmark.move_id
                && rec.state == MoveState::Aborted
                && rec.to.backend == backend_id
        })
    });

    Ok(BackendMoveInspection {
        frozen,
        retired,
        retired_aborted,
        latest_move,
        store_id,
        empty: marks.empty,
        raw_embedded_record: None,
        raw_pg_bound_record,
    })
}

/// Load a specific `move_id` record from `target_backend` and verify its MAC.
#[cfg(feature = "store-postgres")]
pub(crate) fn load_verified_move_record(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    move_id: &str,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
) -> Result<Option<MoveRecord>, MoveError> {
    if target_backend == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let space_dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let st = umbel_store_embedded::inspect_embedded_move_state_with_limit(
                &space_dir,
                opts,
                Some(workspace.connection_limit()),
            )
            .map_err(store_err_to_move_err)?;
            let Some(raw) = st.move_record_json else {
                return Ok(None);
            };
            let rec = MoveRecord::parse_and_verify(raw.as_bytes(), None, attest_key)
                .map_err(store_err_to_move_err)?;
            if rec.id != move_id {
                return Ok(None);
            }
            if rec.space != space.as_str() {
                return Err(MoveError::Corrupt {
                    reason: format!(
                        "move record `{}` names space `{}` instead of `{}`",
                        rec.id, rec.space, space
                    ),
                });
            }
            return Ok(Some(rec));
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let dir = workspace.layout().space_state_dir(space);
            if !super::reconcile::local_embedded_space_has_files(&dir) {
                return Ok(None);
            }
            return Err(MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }));
        }
    }

    let pool = pg_hub
        .pool_for(target_backend)
        .map_err(|err| map_backend_connect_err(target_backend, err))?;
    let row_opt = umbel_store_postgres::load_move_record(&pool, move_id)
        .map_err(|err| map_backend_connect_err(target_backend, err))?;
    let Some(row) = row_opt else {
        return Ok(None);
    };
    let sl = space_lookup_bytes(naming_key, space.as_str());
    let rec = MoveRecord::verify_pg_row(&row, space.as_str(), &sl, attest_key)
        .map_err(store_err_to_move_err)?;
    Ok(Some(rec))
}

/// Persist an updated signed [`MoveRecord`] on `target_backend` with compare-and-set state check
/// (`expected_states`).
///
/// On PostgreSQL, executes `UPDATE ... WHERE move_id = $1 AND state = ANY($expected)` under the
/// space's `RotationLease` advisory transaction lock + `<schema>.head FOR UPDATE`, returning
/// `MoveError::Store(StoreError::Busy)` if another host/process transitioned the record first.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn persist_move_record_cas(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    expected_states: &[MoveState],
    record: &mut MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    now_ms: i64,
) -> Result<(), MoveError> {
    let raw_mac = record.sign(attest_key).map_err(store_err_to_move_err)?;
    let expected_strs: Vec<&str> = expected_states.iter().map(|s| s.as_str()).collect();
    if target_backend == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let space_dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let json_bytes = record
                .to_signed_json_bytes()
                .map_err(store_err_to_move_err)?;
            let json_str = String::from_utf8(json_bytes).map_err(|e| MoveError::Corrupt {
                reason: format!("move record utf8: {e}"),
            })?;
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            umbel_store_embedded::transition_embedded_move_record_cas(
                &space_dir,
                space.as_str(),
                opts,
                &record.id,
                &record.to.store_id,
                &expected_strs,
                &json_str,
                Some(workspace.connection_limit()),
                Some(&verifier),
                |current_raw: &str| {
                    let cur =
                        MoveRecord::parse_and_verify(current_raw.as_bytes(), None, attest_key)?;
                    Ok((cur.id, cur.state.as_str().to_owned()))
                },
            )
            .map_err(store_err_to_move_err)?;
            return Ok(());
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            return Err(MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }));
        }
    }

    let pool = pg_hub
        .pool_for(target_backend)
        .map_err(|err| map_backend_connect_err(target_backend, err))?;
    let schema = SchemaName::for_space(naming_key, space.as_str());
    let sl = space_lookup_bytes(naming_key, space.as_str());
    let row = record
        .to_pg_row(sl.clone(), raw_mac, now_ms)
        .map_err(store_err_to_move_err)?;
    let expected_target_store_id = match record.state {
        MoveState::Aborted => None,
        MoveState::Copying | MoveState::Verified | MoveState::Switched | MoveState::Retired => {
            Some(record.to.store_id.as_str())
        }
    };
    let space_owned = space.as_str().to_owned();
    let expected_id = record.id.clone();
    let expected_owned: Vec<String> = expected_strs.iter().map(|s| (*s).to_owned()).collect();
    let attest = Zeroizing::new(*attest_key);
    let auth_attest = Zeroizing::new(*attest_key);
    let auth_sl = sl.clone();
    transition_move_record_cas_checked(
        &pool,
        &schema,
        &record.id,
        expected_target_store_id,
        MoveRowAuth {
            attest_key: &auth_attest,
            space_id: space.as_str(),
            space_lookup: &auth_sl,
            expected_backend: Some(target_backend),
        },
        MoveCasClock::None,
        move |cur, _| {
            // Authenticate the locked row inside `FOR UPDATE` before mutating it so mid-flight
            // tampering fails closed with `STORE_CORRUPT` instead of being overwritten (`#235`).
            let verified = MoveRecord::verify_pg_row(cur, &space_owned, &sl, &attest)?;
            if verified.id != expected_id
                || !expected_owned.iter().any(|s| s == verified.state.as_str())
            {
                return Err(StoreError::Busy);
            }
            Ok(MoveCasAction::Commit(row, ()))
        },
    )
    .map_err(|err| map_backend_connect_err(target_backend, err))
}

/// Outcome of [`persist_switch_move_record_cas`].
#[cfg(feature = "store-postgres")]
pub(crate) enum SwitchCasOutcome {
    /// Committed `verified -> switched` with authoritative post-lock timestamp `now_ms`.
    Switched(i64),
    /// The freeze deadline (`max_freeze_minutes`) had already elapsed after acquiring the target
    /// transition locks (`#234`); the transaction rolled back without committing `switched`.
    FreezeExpired(i64),
}

/// Verify that an unauthenticated source `FreezeMark::frozen_at` parses as RFC 3339 and agrees
/// with the MAC-authenticated `MoveRecord::frozen_at` (`#244`). Any unparseable timestamp or
/// disagreement fails closed with [`MoveError::Corrupt`] (`STORE_CORRUPT`) so a tampered source
/// mark can never extend an expired freeze window.
#[cfg(feature = "store-postgres")]
pub(crate) fn verify_freeze_timestamp_matches(
    source_frozen_at: &str,
    rec: &MoveRecord,
) -> Result<(), MoveError> {
    if !super::record::is_utc_millis(source_frozen_at)
        || super::record::parse_rfc3339_ms(source_frozen_at).is_none()
    {
        return Err(MoveError::Corrupt {
            reason: format!(
                "source freeze mark frozenAt `{source_frozen_at}` is not canonical UTC-millisecond RFC 3339"
            ),
        });
    }
    if !super::record::is_utc_millis(&rec.frozen_at)
        || super::record::parse_rfc3339_ms(&rec.frozen_at).is_none()
    {
        return Err(MoveError::Corrupt {
            reason: format!(
                "move record `{}` frozenAt `{}` is not canonical UTC-millisecond RFC 3339",
                rec.id, rec.frozen_at
            ),
        });
    }
    if source_frozen_at != rec.frozen_at {
        return Err(MoveError::Corrupt {
            reason: format!(
                "source freeze mark frozenAt `{source_frozen_at}` disagrees with authenticated move record `{}` frozenAt `{}`",
                rec.id, rec.frozen_at
            ),
        });
    }
    Ok(())
}

/// Atomically transition `record` from `Copying` to `Verified`, authenticating the locked current
/// record (`#235`) AND sampling the authoritative clock + checking `max_freeze_minutes` against
/// the authenticated locked `frozenAt` AFTER acquiring the backend's transition locks (`#269`) so
/// a lock wait crossing the freeze deadline never commits `verified` or stamps a stale `copiedAt`.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn persist_verified_move_record_cas(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    record: &mut MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
) -> Result<SwitchCasOutcome, MoveError> {
    persist_deadline_gated_cas(
        workspace,
        pg_hub,
        space,
        target_backend,
        MoveState::Copying,
        MoveState::Verified,
        record,
        attest_key,
        naming_key,
        host_now,
    )
}

/// Atomically transition `record` from `Verified` to `Switched`, authenticating the locked current
/// record (`#235`) AND sampling the authoritative clock + checking `max_freeze_minutes` against
/// the authenticated locked `frozenAt` (`#244`) AFTER acquiring the backend's transition locks
/// (`#234`) so a lock wait crossing the freeze deadline never commits `switched`.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn persist_switch_move_record_cas(
    workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    record: &mut MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
) -> Result<SwitchCasOutcome, MoveError> {
    persist_deadline_gated_cas(
        workspace,
        pg_hub,
        space,
        target_backend,
        MoveState::Verified,
        MoveState::Switched,
        record,
        attest_key,
        naming_key,
        host_now,
    )
}

#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
fn persist_deadline_gated_cas(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    target_backend: &str,
    from_state: MoveState,
    to_state: MoveState,
    record: &mut MoveRecord,
    attest_key: &[u8; 32],
    naming_key: &Zeroizing<[u8; 32]>,
    host_now: std::sync::Arc<dyn Fn() -> i64 + Send + Sync>,
) -> Result<SwitchCasOutcome, MoveError> {
    #[cfg(feature = "store-embedded")]
    enum CasErr {
        Expired(i64),
        Store(StoreError),
        Move(MoveError),
    }
    #[cfg(feature = "store-embedded")]
    impl From<StoreError> for CasErr {
        fn from(err: StoreError) -> Self {
            Self::Store(err)
        }
    }

    if target_backend == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let space_dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let mut committed_now_out = 0i64;
            let expected_id = record.id.clone();
            let expected_sid = record.to.store_id.clone();
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            let res: Result<(), CasErr> =
                umbel_store_embedded::transition_embedded_move_record_cas_with(
                    &space_dir,
                    space.as_str(),
                    opts,
                    &expected_id,
                    &expected_sid,
                    &[from_state.as_str()],
                    Some(workspace.connection_limit()),
                    Some(&verifier),
                    |current_raw: &str| {
                        let cur =
                            MoveRecord::parse_and_verify(current_raw.as_bytes(), None, attest_key)?;
                        if cur.id != record.id || cur.state != from_state {
                            return Err(CasErr::Store(StoreError::Busy));
                        }
                        // Sample the authoritative clock while holding `move.lock` +
                        // `BEGIN IMMEDIATE` so lock waits crossing `max_freeze_minutes` cancel
                        // before committing (`#234`, `#241`, `#269`).
                        let now_ms = effective_now_ms(workspace, pg_hub, host_now())
                            .map_err(CasErr::Move)?;
                        if super::reconcile::is_freeze_expired(workspace, &cur.frozen_at, now_ms)
                            .map_err(CasErr::Move)?
                        {
                            return Err(CasErr::Expired(now_ms));
                        }
                        record.state = to_state;
                        match to_state {
                            MoveState::Verified => {
                                record.copied_at = Some(format_utc_millis(now_ms))
                            }
                            MoveState::Switched => {
                                record.switched_at = Some(format_utc_millis(now_ms))
                            }
                            _ => {}
                        }
                        let _ = record.sign(attest_key)?;
                        let json_bytes = record.to_signed_json_bytes()?;
                        let json_str = String::from_utf8(json_bytes).map_err(|e| {
                            CasErr::Store(StoreError::Corrupt(format!("move record utf8: {e}")))
                        })?;
                        committed_now_out = now_ms;
                        Ok((cur.id, cur.state.as_str().to_owned(), json_str))
                    },
                );
            return match res {
                Ok(()) => Ok(SwitchCasOutcome::Switched(committed_now_out)),
                Err(CasErr::Expired(now_ms)) => Ok(SwitchCasOutcome::FreezeExpired(now_ms)),
                Err(CasErr::Store(err)) => Err(store_err_to_move_err(err)),
                Err(CasErr::Move(err)) => Err(err),
            };
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (from_state, to_state, host_now);
            return Err(MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }));
        }
    }

    let pool = pg_hub
        .pool_for(target_backend)
        .map_err(|err| map_backend_connect_err(target_backend, err))?;
    let other_state_pool = if workspace.config().backends.instances == Instances::Shared {
        let Some(state_backend) = workspace.config().backends.state.as_deref() else {
            return Err(MoveError::TargetUnavailable {
                backend: "state".to_owned(),
                reason: "deployment.state backend is required for shared freeze clock decisions"
                    .to_owned(),
            });
        };
        if state_backend == target_backend {
            None
        } else {
            Some(
                pg_hub
                    .pool_for(state_backend)
                    .map_err(|err| map_backend_connect_err(state_backend, err))?,
            )
        }
    } else {
        None
    };
    let clock_source = if workspace.config().backends.instances == Instances::Shared {
        match other_state_pool.as_ref() {
            Some(other) => MoveCasClock::OtherPool(other),
            None => MoveCasClock::SamePool,
        }
    } else {
        MoveCasClock::None
    };

    let schema = SchemaName::for_space(naming_key, space.as_str());
    let sl = space_lookup_bytes(naming_key, space.as_str());
    let space_owned = space.as_str().to_owned();
    let max_freeze_ms = i64::try_from(workspace.config().backends.max_freeze_minutes)
        .unwrap_or(60)
        .saturating_mul(60_000);
    let mut rec_clone = record.clone();
    let attest = Zeroizing::new(*attest_key);
    let auth_attest = Zeroizing::new(*attest_key);
    let auth_sl = sl.clone();
    let outcome = transition_move_record_cas_checked(
        &pool,
        &schema,
        &record.id,
        Some(record.to.store_id.as_str()),
        MoveRowAuth {
            attest_key: &auth_attest,
            space_id: space.as_str(),
            space_lookup: &auth_sl,
            expected_backend: Some(target_backend),
        },
        clock_source,
        move |cur, pg_now_ms| {
            let verified = MoveRecord::verify_pg_row(cur, &space_owned, &sl, &attest)?;
            if verified.id != rec_clone.id || verified.state != from_state {
                return Err(StoreError::Busy);
            }
            let now_ms = pg_now_ms.unwrap_or_else(|| host_now());
            let Some(frozen_ms) = super::record::parse_rfc3339_ms(&verified.frozen_at) else {
                return Err(StoreError::Corrupt(format!(
                    "move record `{}` frozenAt `{}` is not valid RFC 3339",
                    verified.id, verified.frozen_at
                )));
            };
            if now_ms.saturating_sub(frozen_ms) >= max_freeze_ms {
                return Ok(MoveCasAction::Cancel((
                    SwitchCasOutcome::FreezeExpired(now_ms),
                    rec_clone,
                )));
            }
            rec_clone.state = to_state;
            match to_state {
                MoveState::Verified => rec_clone.copied_at = Some(format_utc_millis(now_ms)),
                MoveState::Switched => rec_clone.switched_at = Some(format_utc_millis(now_ms)),
                _ => {}
            }
            let raw_mac = rec_clone.sign(&attest)?;
            let next_row = rec_clone.to_pg_row(sl.clone(), raw_mac, now_ms)?;
            Ok(MoveCasAction::Commit(
                next_row,
                (SwitchCasOutcome::Switched(now_ms), rec_clone),
            ))
        },
    )
    .map_err(|err| map_backend_connect_err(target_backend, err))?;
    let (cas_outcome, updated_rec) = outcome;
    if matches!(cas_outcome, SwitchCasOutcome::Switched(_)) {
        *record = updated_rec;
    }
    Ok(cas_outcome)
}

/// Validate that a live (non-retired) target move record `rec` on `configured` matches the
/// configured `space`, `to.backend`, and (for `Verified` / `Switched` / `Retired` targets) the
/// live `store_id` (`#210`, `#214`). Shared across fast reconciliation, locked reconciliation, and
/// `spaces.moves` doctor so all three enforce the exact same destination-identity rule.
#[cfg(feature = "store-postgres")]
pub(crate) fn verify_target_move_record_matches_space(
    space: &SpaceId,
    configured: &str,
    live_store_id: Option<&str>,
    rec: &MoveRecord,
) -> Result<(), MoveError> {
    if rec.space != space.as_str() || rec.to.backend != configured {
        return Err(MoveError::Corrupt {
            reason: format!(
                "move record `{}` names space `{}` / target `{}` instead of `{}` / `{}`",
                rec.id, rec.space, rec.to.backend, space, configured
            ),
        });
    }
    if matches!(
        rec.state,
        MoveState::Verified | MoveState::Switched | MoveState::Retired
    ) && live_store_id != Some(rec.to.store_id.as_str())
    {
        return Err(MoveError::Corrupt {
            reason: format!(
                "move `{}` target `{configured}` storeId `{live_store_id:?}` disagrees with signed to.storeId `{}`",
                rec.id, rec.to.store_id
            ),
        });
    }
    Ok(())
}

/// Retire `backend_id` for `space` with `mark` (idempotent if already retired for `mark.move_id`),
/// requiring the live store's `store_id` to match `expected_store_id` inside the retirement
/// transaction whenever provided. When `aborted` is `true`, embedded `move.json` preserves the
/// abort disposition so repeated opens consistently return `SPACE_BACKEND_UNSYNCED`. When
/// `move_record` is supplied, embedded `move.json` embeds the signed `store-move.v1` JSON per
/// §§2.3, 6.3, and D240 (`#213`).
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn retire_backend_for_move(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
    mark: RetiredMark,
    expected_store_id: Option<&str>,
    aborted: bool,
    move_record: Option<&MoveRecord>,
) -> Result<(), MoveError> {
    if backend_id == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let space_dir = workspace.layout().space_state_dir(space);
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let record_json = match move_record {
                Some(rec) => {
                    let bytes = rec.to_signed_json_bytes().map_err(store_err_to_move_err)?;
                    Some(String::from_utf8(bytes).map_err(|e| MoveError::Corrupt {
                        reason: format!("signed move record is not valid UTF-8: {e}"),
                    })?)
                }
                None => None,
            };
            let verifier = crate::store::embedded::build_move_record_verifier(
                workspace.config().clone(),
                workspace.root().to_path_buf(),
            );
            umbel_store_embedded::retire_embedded_space_dir_with_record(
                &space_dir,
                space.as_str(),
                mark,
                expected_store_id,
                aborted,
                record_json.as_deref(),
                opts,
                Some(workspace.connection_limit()),
                Some(&verifier),
            )
            .map_err(store_err_to_move_err)?;
            return Ok(());
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (aborted, move_record);
            return Err(MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }));
        }
    }

    let _ = (aborted, move_record);
    let (ctx, _) = pg_hub
        .context_for_backend(space, backend_id)
        .map_err(|err| map_backend_connect_err(backend_id, err))?;
    retire_pg_space_checked(&ctx, mark, expected_store_id)
        .map_err(|err| map_backend_connect_err(backend_id, err))
}

/// Resume any unfinished retirement (`completed == false`) on `backend_id` for `space`.
#[cfg(feature = "store-postgres")]
pub(crate) fn resume_retire_on_backend(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
) -> Result<bool, MoveError> {
    if backend_id == EMBEDDED_BACKEND {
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
            return umbel_store_embedded::resume_embedded_retire(
                &space_dir,
                space.as_str(),
                opts,
                Some(workspace.connection_limit()),
                Some(&verifier),
            )
            .map_err(store_err_to_move_err);
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            return Err(MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }));
        }
    }

    let (ctx, _) = pg_hub
        .context_for_backend(space, backend_id)
        .map_err(|err| map_backend_connect_err(backend_id, err))?;
    PgSpaceAdmin::new(ctx)
        .retire_resume()
        .map_err(|err| map_backend_connect_err(backend_id, err))
}

/// Thaw a frozen space on `backend_id` ONLY when its durable freeze mark matches
/// `expected_move_id` (and `store_id == expected_store_id` when supplied), checked atomically
/// inside the backend's write lock so a delayed failure from an earlier move can never thaw a
/// newer move's freeze.
#[cfg(feature = "store-postgres")]
pub(crate) fn thaw_backend_for_move(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
    expected_move_id: &str,
    expected_store_id: Option<&str>,
) -> Result<bool, MoveError> {
    if backend_id == EMBEDDED_BACKEND {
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
            return umbel_store_embedded::thaw_embedded_space_dir_checked(
                &space_dir,
                space.as_str(),
                expected_move_id,
                expected_store_id,
                opts,
                Some(workspace.connection_limit()),
                Some(&verifier),
            )
            .map_err(store_err_to_move_err);
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            return Err(MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }));
        }
    }

    let (ctx, _) = pg_hub
        .context_for_backend(space, backend_id)
        .map_err(|err| map_backend_connect_err(backend_id, err))?;
    thaw_pg_space_checked(&ctx, expected_move_id, expected_store_id)
        .map_err(|err| map_backend_connect_err(backend_id, err))
}

/// Verify an embedded move target before retiring its peer source: confirms `store/store.sqlite3`
/// is actually present on disk (never creating an empty replacement), opens it through `move_gate`
/// under `move.lock -> ConnectionLimit -> SQLite` (which establishes D240's `move.json` observer
/// durability barrier and authenticates the signed `moveRecord` MAC), and requires the actual
/// SQLite `meta.store_id` to match `expected_store_id`.
#[cfg(feature = "store-postgres")]
pub(crate) fn verify_live_switched_embedded_target(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] space: &SpaceId,
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] expected_store_id: &str,
) -> Result<(), MoveError> {
    #[cfg(feature = "store-embedded")]
    {
        let space_dir = workspace.layout().space_state_dir(space);
        let require_file = |name: &str| -> Result<(), MoveError> {
            match std::fs::symlink_metadata(space_dir.join("store").join(name)) {
                Ok(meta) if meta.is_file() => Ok(()),
                Ok(_) => Err(MoveError::Corrupt {
                    reason: format!(
                        "switched embedded target for space `{space}` has non-file {name}"
                    ),
                }),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(MoveError::Corrupt {
                    reason: format!(
                        "switched embedded target for space `{space}` is missing {name}"
                    ),
                }),
                Err(e) => Err(MoveError::Store(StoreError::Io(format!("{name}: {e}")))),
            }
        };
        require_file("store.sqlite3")?;
        let opts = umbel_store_embedded::StoreOptions {
            lock_timeout_ms: workspace.config().store.lock_timeout_ms,
        };
        let backend =
            umbel_store_embedded::EmbeddedBackend::new(workspace.layout().space_states_dir(), opts)
                .with_connection_limit(workspace.connection_limit().clone())
                .with_move_record_verifier(crate::store::embedded::build_move_record_verifier(
                    workspace.config().clone(),
                    workspace.root().to_path_buf(),
                ));
        let opened = backend
            .open_space_in(&space_dir, space.as_str())
            .map_err(store_err_to_move_err)?;
        let actual_sid = opened.sqlite.bound_store_id();
        if actual_sid != Some(expected_store_id) {
            return Err(MoveError::Corrupt {
                reason: format!(
                    "switched embedded target store.sqlite3 storeId `{actual_sid:?}` disagrees with signed to.storeId `{expected_store_id}`"
                ),
            });
        }
        // Re-check actual SQLite identities under shared `move.lock` + `ConnectionLimit` without
        // falling back to `move.json`: if `move.json` records a provisioned `memoryStoreId`,
        // `store/memory.sqlite3` must exist as a regular file with that exact `meta.store_id`.
        let probe = umbel_store_embedded::read_embedded_fast_probe_with_limit(
            &space_dir,
            opts,
            Some(workspace.connection_limit()),
        )
        .map_err(store_err_to_move_err)?;
        if probe.doc_store_id.as_deref() != Some(expected_store_id) {
            return Err(MoveError::Corrupt {
                reason: format!(
                    "switched embedded target store.sqlite3 storeId `{:?}` disagrees with signed to.storeId `{expected_store_id}`",
                    probe.doc_store_id
                ),
            });
        }
        if let Some(expected_mem_sid) = probe.move_file_memory_store_id.as_deref() {
            require_file(umbel_store_embedded::MEMORY_FILE)?;
            if probe.mem_db_store_id.as_deref() != Some(expected_mem_sid) {
                return Err(MoveError::Corrupt {
                    reason: format!(
                        "switched embedded target memory.sqlite3 storeId `{:?}` disagrees with move.json memoryStoreId `{expected_mem_sid}`",
                        probe.mem_db_store_id
                    ),
                });
            }
        }
        Ok(())
    }
    #[cfg(not(feature = "store-embedded"))]
    {
        Err(MoveError::Store(StoreError::Unavailable {
            retryable: false,
        }))
    }
}

/// Re-run a backend's `content_digest` (streamed incrementally on PostgreSQL without buffering
/// payloads) and optionally `check()` before switching from `Verified` to `Switched` (D144,
/// section 6.3). Refuses to switch with `STORE_CORRUPT` if either check fails, leaving the frozen
/// source intact.
#[cfg(feature = "store-postgres")]
#[allow(clippy::too_many_arguments)]
pub(crate) fn verify_backend_before_switch(
    #[cfg_attr(not(feature = "store-embedded"), allow(unused_variables))] workspace: &Workspace,
    pg_hub: &PgBackendHub,
    space: &SpaceId,
    backend_id: &str,
    move_id: &str,
    expected_store_id: &str,
    role: &str,
    expected_digest: &str,
    run_health_check: bool,
) -> Result<(), MoveError> {
    if backend_id == EMBEDDED_BACKEND {
        #[cfg(feature = "store-embedded")]
        {
            let space_dir = workspace.layout().space_state_dir(space);
            // Opening the source would provision a replacement. A signed target can
            // still advertise its store ID in move.json after the database disappears.
            if !path_exists_checked(&space_dir.join("store/store.sqlite3"))? {
                let reason =
                    format!("embedded {role} for space `{space}` is missing store.sqlite3");
                return Err(if role == "source" {
                    MoveError::Unsynced {
                        move_id: Some(move_id.to_owned()),
                        reason,
                    }
                } else {
                    MoveError::Corrupt { reason }
                });
            }
            let opts = umbel_store_embedded::StoreOptions {
                lock_timeout_ms: workspace.config().store.lock_timeout_ms,
            };
            let backend = umbel_store_embedded::EmbeddedBackend::new(
                workspace.layout().space_states_dir(),
                opts,
            )
            .with_connection_limit(workspace.connection_limit().clone())
            .with_move_record_verifier(
                crate::store::embedded::build_move_record_verifier(
                    workspace.config().clone(),
                    workspace.root().to_path_buf(),
                ),
            );
            let opened = if role == "target" {
                backend.open_space_for_move_admin(&space_dir, space.as_str())
            } else {
                backend.open_space_in(&space_dir, space.as_str())
            }
            .map_err(store_err_to_move_err)?;
            let live_state = umbel_store_embedded::inspect_embedded_move_state_with_limit(
                &space_dir,
                opts,
                Some(workspace.connection_limit()),
            )
            .map_err(store_err_to_move_err)?;
            if live_state.store_id.as_deref() != Some(expected_store_id) {
                let reason = format!(
                    "{role} backend `{backend_id}` storeId `{:?}` disagrees with signed move record `{expected_store_id}` before switch",
                    live_state.store_id
                );
                return Err(if role == "source" {
                    MoveError::Unsynced {
                        move_id: Some(move_id.to_owned()),
                        reason,
                    }
                } else {
                    MoveError::Corrupt { reason }
                });
            }
            if run_health_check {
                let report = if role == "target" {
                    opened.admin.check_for_move(
                        move_id,
                        expected_store_id,
                        &["copying", "verified"],
                    )
                } else {
                    opened.admin.check()
                }
                .map_err(|err| map_backend_connect_err(backend_id, err))?;
                if !report.healthy() {
                    let failures: Vec<String> = report
                        .findings
                        .iter()
                        .filter(|f| f.severity == umbel_store::CheckSeverity::Fail)
                        .map(|f| format!("{}: {}", f.id, f.message))
                        .collect();
                    return Err(MoveError::Corrupt {
                        reason: format!(
                            "{role} backend `{backend_id}` failed check() before switch: {}",
                            failures.join("; ")
                        ),
                    });
                }
            }
            let content_digest = if role == "target" {
                let verifier = crate::store::embedded::build_move_record_verifier(
                    workspace.config().clone(),
                    workspace.root().to_path_buf(),
                );
                umbel_store_embedded::compute_embedded_move_content_digest(
                    &space_dir,
                    space.as_str(),
                    move_id,
                    expected_store_id,
                    &["copying", "verified"],
                    opts,
                    Some(workspace.connection_limit().clone()),
                    Some(verifier),
                )
                .map_err(|err| map_backend_connect_err(backend_id, err))?
            } else {
                opened
                    .admin
                    .snapshot()
                    .and_then(|snapshot| super::channel::move_content_digest(snapshot.as_ref()))
                    .map_err(|err| map_backend_connect_err(backend_id, err))?
            };
            if content_digest.as_str() != expected_digest {
                let reason = format!(
                    "{role} backend `{backend_id}` content digest `{}` disagrees with signed move record `{expected_digest}` before switch",
                    content_digest.as_str()
                );
                // Spec §6.3 switch step 1: a source whose digest no longer matches answers
                // `SPACE_BACKEND_UNSYNCED`; a damaged/altered target answers `STORE_CORRUPT`.
                return Err(if role == "source" {
                    MoveError::Unsynced {
                        move_id: Some(move_id.to_owned()),
                        reason,
                    }
                } else {
                    MoveError::Corrupt { reason }
                });
            }
            return Ok(());
        }
        #[cfg(not(feature = "store-embedded"))]
        {
            let _ = (
                move_id,
                expected_store_id,
                role,
                expected_digest,
                run_health_check,
            );
            return Err(MoveError::Store(StoreError::Unavailable {
                retryable: false,
            }));
        }
    }

    let stores = if role == "target" {
        pg_hub
            .open_space_on_backend_for_move_verify(space, backend_id, move_id, expected_store_id)
            .map_err(|err| map_backend_connect_err(backend_id, err))?
    } else {
        pg_hub
            .open_space_on_backend_checked(space, backend_id, false, Some(expected_store_id))
            .map_err(|err| map_backend_connect_err(backend_id, err))?
    };
    let pg_admin = stores.pg_admin.as_ref().ok_or_else(|| {
        MoveError::Store(StoreError::Io(
            "PostgreSQL space is missing its admin handle".to_owned(),
        ))
    })?;
    if run_health_check {
        let report = pg_admin
            .check_streaming()
            .map_err(|err| map_backend_connect_err(backend_id, err))?;
        if !report.healthy() {
            let failures: Vec<String> = report
                .findings
                .iter()
                .filter(|f| f.severity == umbel_store::CheckSeverity::Fail)
                .map(|f| format!("{}: {}", f.id, f.message))
                .collect();
            return Err(MoveError::Corrupt {
                reason: format!(
                    "{role} backend `{backend_id}` failed check() before switch: {}",
                    failures.join("; ")
                ),
            });
        }
    }
    let mode = if role == "source" {
        PgMoveDigestMode::FrozenSource {
            expected_move_id: move_id,
            expected_store_id,
        }
    } else {
        PgMoveDigestMode::MoveTarget {
            expected_move_id: move_id,
            expected_store_id,
            expected_states: &["verified"],
        }
    };
    let content_digest = compute_pg_move_content_digest(pg_admin.context(), mode)
        .map_err(|err| map_backend_connect_err(backend_id, err))?;
    if content_digest.as_str() != expected_digest {
        let reason = format!(
            "{role} backend `{backend_id}` content digest `{}` disagrees with signed move record `{expected_digest}` before switch",
            content_digest.as_str()
        );
        return Err(if role == "source" {
            MoveError::Unsynced {
                move_id: Some(move_id.to_owned()),
                reason,
            }
        } else {
            MoveError::Corrupt { reason }
        });
    }
    Ok(())
}

#[cfg(feature = "store-postgres")]
pub(crate) fn map_keyring_move_err(err: StoreError) -> MoveError {
    let err = map_keyring_unavailable(err);
    match err {
        StoreError::Invalid(msg) if msg.starts_with(codes::KEYRING_UNAVAILABLE) => {
            MoveError::KeyringUnavailable { reason: msg }
        }
        other => store_err_to_move_err(other),
    }
}

#[cfg(feature = "store-postgres")]
pub(crate) fn map_backend_connect_err(backend_id: &str, err: StoreError) -> MoveError {
    match err {
        StoreError::Unavailable { .. } => MoveError::TargetUnavailable {
            backend: backend_id.to_owned(),
            reason: err.to_string(),
        },
        StoreError::Corrupt(reason) => MoveError::Corrupt { reason },
        StoreError::Invalid(msg) if msg.starts_with(codes::KEYRING_UNAVAILABLE) => {
            MoveError::KeyringUnavailable { reason: msg }
        }
        other => MoveError::Store(other),
    }
}

#[cfg(feature = "store-embedded")]
pub(crate) fn path_exists_checked(path: &std::path::Path) -> Result<bool, MoveError> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(MoveError::Store(StoreError::Io(format!(
            "{}: {err}",
            path.display()
        )))),
    }
}

#[cfg_attr(
    not(any(feature = "store-embedded", feature = "store-postgres")),
    allow(dead_code)
)]
pub(crate) fn store_err_to_move_err(err: StoreError) -> MoveError {
    match err {
        StoreError::Corrupt(reason) => MoveError::Corrupt { reason },
        StoreError::Retired { to } => MoveError::Moved {
            to: to.unwrap_or_else(|| "unknown".to_owned()),
            move_id: None,
        },
        other => MoveError::Store(other),
    }
}

#[cfg(all(test, feature = "store-embedded", feature = "store-postgres"))]
mod tests {
    use super::*;
    use crate::moves::record::{MOVE_RECORD_VERSION, MoveEnd, MoveHeads, MoveState};

    /// `#194`: Embedded `load_verified_move_record` MUST reject a validly signed `MoveRecord`
    /// copied from another space's directory (`rec.space != space`) with `MoveError::Corrupt`.
    #[test]
    fn embedded_load_verified_move_record_rejects_wrong_space() {
        let td = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            td.path().join("umbel.toml"),
            "config_version = 10\ndefault_space = \"main\"\n",
        )
        .unwrap();
        let ws = Workspace::open(td.path()).expect("open workspace");
        let space = SpaceId::parse("main").expect("space id");
        let space_dir = ws.layout().space_state_dir(&space);
        std::fs::create_dir_all(&space_dir).unwrap();

        let attest_key = [0x5Au8; 32];
        let move_id = "mv-19400000000000000000000000000194";
        let mut rec = MoveRecord {
            version: MOVE_RECORD_VERSION,
            id: move_id.to_owned(),
            space: "other".to_owned(),
            from: MoveEnd {
                backend: "pg1".to_owned(),
                store_id: "src-1".to_owned(),
            },
            to: MoveEnd {
                backend: EMBEDDED_BACKEND.to_owned(),
                store_id: format!("mv:{move_id}:abcd"),
            },
            digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000"
                .to_owned(),
            heads: MoveHeads {
                documents: 0,
                memory: 0,
            },
            state: MoveState::Aborted,
            frozen_at: "2026-12-01T00:00:00.000Z".to_owned(),
            copied_at: None,
            switched_at: None,
            retired_at: None,
            mac: String::new(),
        };
        rec.sign(&attest_key).expect("sign record");
        let signed_json =
            String::from_utf8(rec.to_signed_json_bytes().expect("signed json")).unwrap();

        let move_payload = serde_json::json!({
            "version": 1,
            "state": "retired",
            "moveId": rec.id,
            "targetBackend": "pg1",
            "retiredAt": "2026-12-01T00:01:00.000Z",
            "aborted": true,
            "moveRecord": signed_json,
        });
        std::fs::write(
            space_dir.join("move.json"),
            serde_json::to_vec(&move_payload).unwrap(),
        )
        .unwrap();

        let pg_hub = PgBackendHub::new(std::sync::Arc::new(ws.clone()));
        let err = load_verified_move_record(
            &ws,
            &pg_hub,
            &space,
            EMBEDDED_BACKEND,
            move_id,
            &attest_key,
            &Zeroizing::new([0x33; 32]),
        )
        .expect_err("embedded load_verified_move_record must reject foreign-space record (#194)");
        assert!(
            matches!(err, MoveError::Corrupt { ref reason } if reason.contains("other") && reason.contains("main")),
            "expected MoveError::Corrupt naming mismatched spaces, got: {err:?}"
        );
    }
}
