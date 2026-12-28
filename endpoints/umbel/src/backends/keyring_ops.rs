//! Host keyring operations: `store-rekey`, `store-root-rotate`, and `store-keyring-verify`
//! (phase 6 specification, sections 4.7, 5.3, 7.1 and 7.2; D138, D149).
//!
//! CLI-only and operator-only. Never prints, logs, or returns secret material, database passwords,
//! key-service PINs, or raw key bytes.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;

use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use umbel_store::StoreError;
use umbel_store::conformance::CertificationScope;
use umbel_store::memory::{format_instant, parse_instant};
use umbel_store_postgres::{
    DEFAULT_STATE_LOOKUP_RETENTION_MS, EpochState, FixedClock, KeyState, KeyringBackend,
    NAMING_KEY, PgAdminConnection, PgClock, PgKeyAdmin, PgPool, PgStateContext, PgStateKeyAdmin,
    RekeySpaceError, RekeySpaceOutcome, STATE_LOOKUP_PREV_KEY, STATE_SPACE_NAME, SchemaName,
    check_schema_version, check_server_support, encode_hex, fill_random, space_schema_exists,
    system_clock, today_utc, verify_files_keyring_copy, verify_pg_keyring_dump,
    verify_pg_keyring_pool,
};
use zeroize::Zeroizing;

use super::cert::{CertFailure, verify_backend_certification};
use super::host_keys::StagedHostKeys;
use super::postgres::{
    admin_connect_config, check_separation_preserving_source, connect_backend_runtime,
    find_backend, map_keyring_unavailable, open_keyring_with_clock, runtime_connect_config,
};
use super::resolve_path;
use crate::store::{Hub, codes, command_error};
use crate::workspace::{Connection, EMBEDDED_BACKEND, KeyringConfig, SpaceId, Workspace};

/// Adapter wrapping an advancing `afd::Clock` (or live wall clock) as a [`PgClock`] so long
/// operations sample the current time at commit instead of pinning command-start time.
pub(crate) struct LiveCommandClock(Option<Arc<dyn afd::Clock>>);

impl LiveCommandClock {
    pub(crate) fn shared(clock: Option<Arc<dyn afd::Clock>>) -> Arc<dyn PgClock> {
        Arc::new(Self(clock))
    }
}

impl PgClock for LiveCommandClock {
    fn now_ms(&self) -> i64 {
        match &self.0 {
            Some(c) => c.now(),
            None => system_clock().now_ms(),
        }
    }
}

/// Strict RFC 3339 UTC timestamp parser for `store-rekey destroyBefore`.
///
/// Accepts `YYYY-MM-DDTHH:MM:SS[.fff]Z` or trailing `+00:00`. Rejects relative durations,
/// `"now"`, dates without times, and non-UTC offsets.
pub(crate) fn parse_destroy_before_utc(
    raw: &str,
    now_ms: i64,
) -> Result<(i64, String), StoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(StoreError::Invalid(
            "destroyBefore must be an explicit RFC 3339 UTC timestamp (e.g. 2026-12-01T00:00:00Z)"
                .to_owned(),
        ));
    }
    let normalized = if let Some(prefix) = trimmed.strip_suffix("+00:00") {
        format!("{prefix}Z")
    } else {
        trimmed.to_owned()
    };
    let ms = parse_instant(&normalized).map_err(|_| {
        StoreError::Invalid(format!(
            "destroyBefore `{trimmed}` is not a valid RFC 3339 UTC timestamp; \
             use YYYY-MM-DDTHH:MM:SS[.fff]Z (no relative times or defaults)"
        ))
    })?;
    if ms > now_ms {
        return Err(StoreError::Invalid(format!(
            "destroyBefore `{}` is in the future (current time is `{}`)",
            format_instant(ms),
            format_instant(now_ms)
        )));
    }
    Ok((ms, format_instant(ms)))
}

/// Request options for [`rekey_workspace`].
pub(crate) struct RekeyRequest {
    pub(crate) space: Option<String>,
    pub(crate) state: bool,
    pub(crate) all: bool,
    pub(crate) now: bool,
    pub(crate) host_keys: bool,
    pub(crate) destroy_before: Option<String>,
    pub(crate) confirm_destroy: bool,
}

/// Candidate retired epoch that `destroyBefore` would destroy early.
#[derive(Debug, Clone)]
pub(crate) struct DestroyCandidate {
    pub(crate) space: String,
    pub(crate) backend: String,
    pub(crate) epoch: u64,
    pub(crate) retired_at: String,
}

/// Outcome of [`rekey_workspace`].
pub(crate) enum RekeyOutcome {
    /// Completed cleanly.
    Done(Value),
    /// One or more spaces or host-key publication steps failed; `data` preserves the full report
    /// of every space and key already rotated or destroyed so nothing is concealed.
    PartialFailure { error: StoreError, data: Value },
    /// `destroyBefore` was supplied without `confirmDestroy=true`: zero mutations were made.
    ConfirmationRequired {
        cutoff_rfc3339: String,
        candidates: Vec<DestroyCandidate>,
    },
}

/// Run `store-rekey` for one space, `@state`, all PostgreSQL spaces (+ `@state`), and/or host keys.
pub(crate) fn rekey_workspace(
    workspace: &Workspace,
    stores: &Hub,
    req: &RekeyRequest,
    clock: Arc<dyn PgClock>,
) -> Result<RekeyOutcome, StoreError> {
    let config = workspace.config();
    let target_modes =
        usize::from(req.space.is_some()) + usize::from(req.state) + usize::from(req.all);
    if target_modes > 1 {
        return Err(StoreError::Invalid(
            "pass at most one of `space`, `state=true`, or `all=true`".to_owned(),
        ));
    }

    let start_ms = clock.now_ms();
    let destroy_cutoff = match &req.destroy_before {
        Some(raw) => Some(parse_destroy_before_utc(raw, start_ms)?),
        None => None,
    };

    let has_epoch_target = req.space.is_some() || req.state || req.all;
    if (req.now || destroy_cutoff.is_some()) && !has_epoch_target {
        return Err(StoreError::Invalid(
            "`now=true` and `destroyBefore` require a target: pass `space=<id>`, `state=true`, or `all=true`"
                .to_owned(),
        ));
    }
    if !has_epoch_target && !req.host_keys {
        return Err(StoreError::Invalid(
            "nothing to rekey: pass `space=<id>`, `state=true`, `all=true`, and/or `hostKeys=true`"
                .to_owned(),
        ));
    }

    // Resolve target PostgreSQL spaces and optional `@state`.
    let target_spaces: Vec<(String, String)> = if let Some(space_str) = &req.space {
        let id = SpaceId::parse(space_str).map_err(StoreError::invalid)?;
        if !workspace.has_space(id.as_str()) {
            return Err(StoreError::Invalid(format!(
                "space `{}` is not declared in this workspace",
                id.as_str()
            )));
        }
        let backend_id = config.backends.backend_of(&id);
        if backend_id == EMBEDDED_BACKEND {
            return Err(StoreError::Invalid(format!(
                "space `{}` uses the embedded backend and has no PostgreSQL epoch keys to rekey",
                id.as_str()
            )));
        }
        vec![(id.as_str().to_owned(), backend_id.to_owned())]
    } else if req.all {
        config
            .spaces
            .iter()
            .filter_map(|s| {
                let backend_id = config.backends.backend_of(&s.id);
                if backend_id == EMBEDDED_BACKEND {
                    None
                } else {
                    Some((s.id.as_str().to_owned(), backend_id.to_owned()))
                }
            })
            .collect()
    } else {
        Vec::new()
    };

    let target_state: Option<String> = if req.state {
        match config.backends.state.as_deref() {
            Some(backend_id) => Some(backend_id.to_owned()),
            None => {
                return Err(StoreError::Invalid(
                    "no `deployment.state` PostgreSQL backend is configured in this workspace"
                        .to_owned(),
                ));
            }
        }
    } else if req.all {
        config.backends.state.clone()
    } else {
        None
    };

    if req.all && target_spaces.is_empty() && target_state.is_none() && !req.host_keys {
        return Err(StoreError::Invalid(
            "no spaces or deployment.state in this workspace are assigned to a PostgreSQL backend"
                .to_owned(),
        ));
    }

    // Open keyring only if we have PG targets or if a keyring is configured for host-key rotation.
    // Pass the live advancing `clock` so `mark_epoch_retired` stamps the actual retirement commit
    // time rather than the command's start time.
    let opened_kr = if !target_spaces.is_empty()
        || target_state.is_some()
        || (req.host_keys && config.backends.keyring.is_some())
    {
        Some(
            open_keyring_with_clock(config, workspace.root(), false, Arc::clone(&clock))
                .map_err(map_keyring_unavailable)?,
        )
    } else {
        None
    };

    // Connect runtime pools once per distinct backend referenced by `target_spaces` and
    // `target_state`, verifying runtime-role keyring separation AND required backend certification
    // (`CertificationScope::Space` for space backends, `CertificationScope::Full` for `@state`)
    // before any mutation or preview. When `hostKeys=true` mutates the workspace-wide PostgreSQL
    // keyring, ALSO verify separation against EVERY declared PostgreSQL content backend (without
    // requiring certification of unrelated spaces).
    let mut pools: HashMap<String, PgPool> = HashMap::new();
    let mut required_scopes: BTreeMap<String, CertificationScope> = BTreeMap::new();
    for (_, backend_id) in &target_spaces {
        required_scopes
            .entry(backend_id.clone())
            .or_insert(CertificationScope::Space);
    }
    if let Some(state_backend_id) = &target_state {
        required_scopes.insert(state_backend_id.clone(), CertificationScope::Full);
    }
    for (backend_id, required_scope) in &required_scopes {
        let b_cfg = find_backend(config, backend_id)?;
        let pool = connect_backend_runtime(config, workspace.root(), b_cfg).map_err(|e| {
            annotate_backend_error(backend_id, "failed to connect PostgreSQL backend", e)
        })?;
        if let Some(kr_pool) = opened_kr.as_ref().and_then(|o| o.pg_pool.as_ref()) {
            check_separation_preserving_source(&pool, kr_pool).map_err(|e| {
                annotate_backend_error(backend_id, "keyring cluster separation check failed", e)
            })?;
        }
        if let Some(opened) = opened_kr.as_ref() {
            verify_target_backend_certified(backend_id, &pool, &opened.keyring, *required_scope)?;
        }
        pools.insert(backend_id.clone(), pool);
    }
    if req.host_keys
        && let Some(kr_pool) = opened_kr.as_ref().and_then(|o| o.pg_pool.as_ref())
    {
        for b_cfg in &config.backends.backends {
            if !pools.contains_key(&b_cfg.id) {
                let pool = connect_backend_runtime(config, workspace.root(), b_cfg).map_err(|e| {
                    annotate_backend_error(
                        &b_cfg.id,
                        "hostKeys=true requires verifying keyring cluster separation against every declared PostgreSQL backend",
                        e,
                    )
                })?;
                check_separation_preserving_source(&pool, kr_pool).map_err(|e| {
                    annotate_backend_error(&b_cfg.id, "keyring cluster separation check failed", e)
                })?;
                pools.insert(b_cfg.id.clone(), pool);
            }
        }
    }

    // Safety check for `destroyBefore`: refuse without `confirmDestroy=true` BEFORE making ANY
    // mutation (neither epoch rotation nor host-key rotation nor epoch destruction).
    if let Some((cutoff_ms, cutoff_rfc3339)) = &destroy_cutoff
        && !req.confirm_destroy
    {
        let mut candidates = Vec::new();
        if let Some(opened) = &opened_kr {
            let naming_key = opened
                .keyring
                .load_long_lived_key(NAMING_KEY)
                .map_err(map_keyring_unavailable)?;
            for (space_id, backend_id) in &target_spaces {
                let b_cfg = find_backend(config, backend_id)?;
                let pool = &pools[backend_id];
                let schema = SchemaName::for_space(&naming_key, space_id);
                let admin = PgKeyAdmin::new(
                    pool.clone(),
                    Arc::clone(&opened.keyring),
                    backend_id.clone(),
                    space_id.clone(),
                    schema,
                    b_cfg.rotate_hours,
                )
                .with_clock(Arc::clone(&clock));
                for entry in admin.list_retired_before(*cutoff_ms)? {
                    candidates.push(DestroyCandidate {
                        space: space_id.clone(),
                        backend: backend_id.clone(),
                        epoch: entry.epoch,
                        retired_at: format_instant(entry.retired_at.unwrap_or(entry.created_at)),
                    });
                }
            }
            if let Some(state_backend_id) = &target_state {
                let b_cfg = find_backend(config, state_backend_id)?;
                let pool = &pools[state_backend_id];
                let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
                let state_ctx = PgStateContext::new(
                    pool.clone(),
                    Arc::clone(&opened.keyring),
                    state_backend_id.clone(),
                    schema,
                    b_cfg.rotate_hours,
                );
                let admin = state_ctx.key_admin().with_clock(Arc::clone(&clock));
                for entry in admin.list_retired_before(*cutoff_ms)? {
                    candidates.push(DestroyCandidate {
                        space: STATE_SPACE_NAME.to_owned(),
                        backend: state_backend_id.clone(),
                        epoch: entry.epoch,
                        retired_at: format_instant(entry.retired_at.unwrap_or(entry.created_at)),
                    });
                }
            }
        }
        return Ok(RekeyOutcome::ConfirmationRequired {
            cutoff_rfc3339: cutoff_rfc3339.clone(),
            candidates,
        });
    }

    // Execute space and `@state` rekeying + optional early destruction. Collect every target's
    // outcome into `space_reports` without aborting early so a failure on one target never
    // conceals committed rotations or epoch destructions on earlier or later targets.
    let mut space_reports =
        Vec::with_capacity(target_spaces.len() + usize::from(target_state.is_some()));
    let mut primary_error: Option<StoreError> = None;
    if !target_spaces.is_empty() || target_state.is_some() {
        let opened = opened_kr.as_ref().ok_or_else(|| {
            StoreError::Invalid(
                "keyring configuration is required to rekey PostgreSQL spaces".to_owned(),
            )
        })?;
        let naming_key = opened
            .keyring
            .load_long_lived_key(NAMING_KEY)
            .map_err(map_keyring_unavailable)?;
        for (space_id, backend_id) in &target_spaces {
            let b_cfg = find_backend(config, backend_id)?;
            let pool = &pools[backend_id];
            let schema = SchemaName::for_space(&naming_key, space_id);
            let admin = PgKeyAdmin::new(
                pool.clone(),
                Arc::clone(&opened.keyring),
                backend_id.clone(),
                space_id.clone(),
                schema,
                b_cfg.rotate_hours,
            )
            .with_clock(Arc::clone(&clock));
            let res = admin.rekey_on_demand(
                req.now,
                b_cfg.recovery_days,
                destroy_cutoff.as_ref().map(|(ms, _)| *ms),
            );
            record_target_rekey_result(
                space_id,
                backend_id,
                res,
                &mut space_reports,
                &mut primary_error,
            );
        }
        if let Some(state_backend_id) = &target_state {
            let b_cfg = find_backend(config, state_backend_id)?;
            let pool = &pools[state_backend_id];
            let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
            let state_ctx = PgStateContext::new(
                pool.clone(),
                Arc::clone(&opened.keyring),
                state_backend_id.clone(),
                schema,
                b_cfg.rotate_hours,
            );
            let admin = state_ctx.key_admin().with_clock(Arc::clone(&clock));
            let res = admin.rekey_on_demand(
                req.now,
                b_cfg.recovery_days,
                destroy_cutoff.as_ref().map(|(ms, _)| *ms),
            );
            record_target_rekey_result(
                STATE_SPACE_NAME,
                state_backend_id,
                res,
                &mut space_reports,
                &mut primary_error,
            );
        }
    }

    // Execute host-key rotation with two-phase staging:
    // 1. Validate `state/keys/` (`O_NOFOLLOW`) and stage all replacement temp files BEFORE any
    //    external keyring mutation commits.
    // 2. Commit keyring `host:*` rotation (PostgreSQL transaction or files keyring) FIRST. If the
    //    keyring update fails (denied UPDATE privilege, HSM wrap failure, etc.), the staged local
    //    temp files are dropped/cleaned up and ZERO local key files were modified.
    // 3. Only after the keyring commit succeeds, atomically rename the staged local key files.
    let mut local_rotated = Vec::new();
    let mut keyring_rotated = Vec::new();
    let mut keyring_commit_unknown = false;
    let mut keyring_affected_keys = Vec::new();
    let mut keyring_state_mutated = false;
    let mut keyring_generation_saved = true;
    let mut host_keys_error: Option<Value> = None;
    let mut marker_failed = false;
    let mut sync_failed = false;
    if req.host_keys {
        let host_res: Result<(), StoreError> = (|| {
            let staged = StagedHostKeys::stage(workspace.root())?;
            let pg_kr_admin = match (&opened_kr, config.backends.keyring.as_ref()) {
                (Some(opened), Some(KeyringConfig::Postgres { connection, .. })) => {
                    let pg_kr = opened.pg_keyring.as_ref().ok_or_else(|| {
                        StoreError::Invalid("PostgreSQL keyring handle unavailable".to_owned())
                    })?;
                    let admin_cfg = admin_connect_config(
                        workspace.root(),
                        connection,
                        30_000,
                        config.store.lock_timeout_ms,
                        "keyring",
                    )?;
                    let kr_admin =
                        PgAdminConnection::connect(admin_cfg).map_err(map_keyring_unavailable)?;
                    Some((pg_kr, kr_admin))
                }
                _ => None,
            };

            if let Some((pg_kr, kr_admin)) = pg_kr_admin {
                // If `deployment.state` is configured and the PostgreSQL keyring holds `host:*`
                // keys, perform a two-phase authenticated anchor transition on `@state`
                // (`host-keys:sealed`) under `HostKeyBootstrapLock` so restarted shared hosts
                // accept the new key generation (and recover cleanly from a crash between keyring
                // commit and anchor finalization) while preserving receipt verification.
                enum PgHostRotatePlan {
                    Shared {
                        state_ctx: Box<PgStateContext>,
                        lock: umbel_store_postgres::HostKeyBootstrapLock,
                        replacements: BTreeMap<String, Zeroizing<Vec<u8>>>,
                        next_digests: BTreeMap<String, String>,
                    },
                    SkipEmptyManaged,
                    Unmanaged,
                }
                let rotate_plan = if let (Some(opened), Some(state_backend_id)) =
                    (&opened_kr, config.backends.state.as_deref())
                {
                    let b_cfg = find_backend(config, state_backend_id)?;
                    let state_pool = match pools.get(state_backend_id) {
                        Some(p) => p.clone(),
                        None => connect_backend_runtime(config, workspace.root(), b_cfg).map_err(
                            |e| {
                                annotate_backend_error(
                                    state_backend_id,
                                    "failed to connect deployment.state backend",
                                    e,
                                )
                            },
                        )?,
                    };
                    if required_scopes.get(state_backend_id) != Some(&CertificationScope::Full) {
                        verify_target_backend_certified(
                            state_backend_id,
                            &state_pool,
                            &opened.keyring,
                            CertificationScope::Full,
                        )?;
                    }
                    let naming_key = opened
                        .keyring
                        .load_long_lived_key(NAMING_KEY)
                        .map_err(map_keyring_unavailable)?;
                    let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
                    let state_ctx = PgStateContext::new(
                        state_pool,
                        Arc::clone(&opened.keyring),
                        state_backend_id.to_owned(),
                        state_schema,
                        b_cfg.rotate_hours,
                    );
                    state_ctx
                        .deployment_registry()
                        .check_no_active_state_move()?;
                    // Acquire `HostKeyBootstrapLock` FIRST, reconcile any prior crashed rotation,
                    // then inspect the keyring inventory and derive both digest maps under the
                    // lock so concurrent rotations can never stage an obsolete generation and an
                    // unsealed/empty or partial shared bootstrap can never be sealed or rotated
                    // outside the lock.
                    let lock = state_ctx
                        .deployment_registry()
                        .acquire_host_key_bootstrap_lock()?;
                    lock.reconcile_pending_host_key_rotation(&state_ctx)?;
                    let existing_logical = pg_kr
                        .inspect_logical_host_keys()
                        .map_err(map_keyring_unavailable)?;
                    let has_anchor = lock.has_sealed_keys_anchor(&state_ctx)?;
                    if existing_logical.is_empty() {
                        lock.release();
                        if has_anchor {
                            return Err(StoreError::Corrupt(
                                "@state anchor `host-keys:sealed` exists but PostgreSQL keyring holds zero `host:*` keys"
                                    .to_owned(),
                            ));
                        }
                        if workspace.is_shared_deployment() {
                            return Err(StoreError::Conflict {
                                current: Some(
                                    "shared deployment host-key bootstrap is incomplete (missing all 6 required `host:*` keys); start a shared host to finish initial bootstrap before running `store-rekey hostKeys=true`"
                                        .to_owned(),
                                ),
                            });
                        }
                        PgHostRotatePlan::SkipEmptyManaged
                    } else {
                        if !has_anchor {
                            let missing: Vec<String> = umbel_store_postgres::HOST_KEY_NAMES
                                .iter()
                                .map(|short| umbel_store_postgres::host_key_name(short))
                                .filter(|full| !existing_logical.contains_key(full))
                                .collect();
                            if !missing.is_empty() {
                                lock.release();
                                return Err(StoreError::Conflict {
                                    current: Some(format!(
                                        "shared deployment host-key bootstrap is incomplete (missing {}); start a shared host to finish initial bootstrap before running `store-rekey hostKeys=true`",
                                        missing.join(", ")
                                    )),
                                });
                            }
                        }
                        let mut replacements = BTreeMap::new();
                        let mut current_digests = BTreeMap::new();
                        let mut next_digests = BTreeMap::new();
                        for (logical_name, (byte_len, cur_sha256)) in existing_logical {
                            let mut fresh = Zeroizing::new(vec![0u8; byte_len]);
                            fill_random(&mut fresh)?;
                            let next_sha256 =
                                format!("sha256:{}", encode_hex(&Sha256::digest(&*fresh)));
                            let short = logical_name
                                .strip_prefix("host:")
                                .unwrap_or(&logical_name)
                                .to_owned();
                            current_digests.insert(short.clone(), cur_sha256);
                            next_digests.insert(short, next_sha256);
                            replacements.insert(logical_name, fresh);
                        }
                        lock.stage_host_key_rotation(&state_ctx, &current_digests, &next_digests)?;
                        PgHostRotatePlan::Shared {
                            state_ctx: Box::new(state_ctx),
                            lock,
                            replacements,
                            next_digests,
                        }
                    }
                } else {
                    PgHostRotatePlan::Unmanaged
                };

                match rotate_plan {
                    PgHostRotatePlan::SkipEmptyManaged => {}
                    PgHostRotatePlan::Shared {
                        state_ctx,
                        lock,
                        replacements,
                        next_digests,
                    } => match pg_kr
                        .rotate_host_keys_with_replacements_partial(&kr_admin, Some(&replacements))
                    {
                        Ok(rotated) => {
                            keyring_rotated = rotated;
                            lock.finalize_host_key_rotation_and_release(&state_ctx, &next_digests)?;
                        }
                        Err(partial) => {
                            if partial.committed {
                                keyring_rotated = partial.affected_keys;
                                let _ = lock.finalize_host_key_rotation_and_release(
                                    &state_ctx,
                                    &next_digests,
                                );
                            } else if partial.commit_unknown {
                                keyring_commit_unknown = true;
                                keyring_affected_keys = partial.affected_keys;
                                lock.release();
                            } else {
                                lock.abort_staged_host_key_rotation_and_release(&state_ctx);
                            }
                            return Err(map_keyring_unavailable(partial.error));
                        }
                    },
                    PgHostRotatePlan::Unmanaged => {
                        match pg_kr.rotate_host_keys_with_partial(&kr_admin) {
                            Ok(rotated) => {
                                keyring_rotated = rotated;
                            }
                            Err(partial) => {
                                if partial.committed {
                                    keyring_rotated = partial.affected_keys;
                                } else if partial.commit_unknown {
                                    keyring_commit_unknown = true;
                                    keyring_affected_keys = partial.affected_keys;
                                }
                                return Err(map_keyring_unavailable(partial.error));
                            }
                        }
                    }
                }
            } else if let (Some(opened), Some(KeyringConfig::Files)) =
                (&opened_kr, config.backends.keyring.as_ref())
            {
                let files_kr = opened.files_keyring.as_ref().ok_or_else(|| {
                    StoreError::Invalid("file keyring handle unavailable".to_owned())
                })?;
                match files_kr.rotate_host_keys_detailed() {
                    Ok(rotated) => keyring_rotated = rotated,
                    Err(partial) => {
                        keyring_rotated = partial.rotated;
                        keyring_state_mutated = partial.state_mutated;
                        keyring_generation_saved = partial.generation_saved;
                        return Err(partial.error);
                    }
                }
            }

            match staged.commit() {
                Ok(committed) => {
                    local_rotated = committed;
                    Ok(())
                }
                Err(partial) => {
                    local_rotated = partial.committed;
                    marker_failed = partial.marker_failed;
                    sync_failed = partial.sync_failed;
                    Err(partial.error)
                }
            }
        })();
        if let Err(err) = host_res {
            let ce = command_error(&err);
            host_keys_error = Some(json!({ "code": ce.code, "message": ce.message }));
            if primary_error.is_none() {
                primary_error = Some(err);
            }
        }
    }

    stores.pg_hub().refresh_keyring_if_open();

    let restart_required = marker_failed
        || sync_failed
        || keyring_commit_unknown
        || !keyring_generation_saved
        || local_rotated.iter().any(|name| name != "http.token")
        || !keyring_rotated.is_empty();
    let host_keys_note = if marker_failed {
        Some(
            "Rotated `http.token`, but publishing `http.token.generation` failed; restarting alone will fail closed if a previous generation marker exists. Re-run `umbel call store-rekey hostKeys=true` to republish a matching `(http.token, http.token.generation)` pair, and restart running `umbel serve` processes if any `state/keys/*.key` files rotated.",
        )
    } else if sync_failed {
        Some(
            "Replaced local host key files, but syncing `state/keys/` failed; verify filesystem health and re-run `umbel call store-rekey hostKeys=true`.",
        )
    } else if keyring_commit_unknown {
        Some(
            "The PostgreSQL COMMIT acknowledgement for `host:*` keyring rotation was lost and transaction status could not be resolved; inspect keyring health before re-running `umbel call store-rekey hostKeys=true`.",
        )
    } else if !keyring_generation_saved && (!keyring_rotated.is_empty() || keyring_state_mutated) {
        Some(
            "Files keyring state or `host:*` files changed before saving `state.json` succeeded; re-run `umbel call store-rekey hostKeys=true` and restart running `umbel serve` processes.",
        )
    } else if !local_rotated.is_empty() {
        Some(if restart_required {
            "HTTP bearer token (`http.token`) reloads automatically on running `umbel serve` instances; restart running `umbel serve` processes so in-memory approval, person, and relay signing keys reload the rotated host keys."
        } else {
            "HTTP bearer token (`http.token`) reloads automatically on running `umbel serve` instances."
        })
    } else if !keyring_rotated.is_empty() {
        Some(
            "Rotated keyring `host:*` entries; restart all running `umbel serve` instances so in-memory approval, person, relay, and rate-limit signing keys reload the rotated host keys.",
        )
    } else {
        None
    };

    let report = json!({
        "now": format_instant(clock.now_ms()),
        "spaces": space_reports,
        "hostKeys": {
            "requested": req.host_keys,
            "localRotated": local_rotated,
            "keyringRotated": keyring_rotated,
            "keyringCommitUnknown": keyring_commit_unknown,
            "keyringAffectedKeys": keyring_affected_keys,
            "keyringStateMutated": keyring_state_mutated,
            "keyringGenerationSaved": keyring_generation_saved,
            "markerFailed": marker_failed,
            "syncFailed": sync_failed,
            "restartRequired": restart_required,
            "note": host_keys_note,
            "error": host_keys_error,
        },
        "destroyBefore": destroy_cutoff.as_ref().map(|(_, s)| s.clone()),
    });

    if let Some(error) = primary_error {
        return Ok(RekeyOutcome::PartialFailure {
            error,
            data: report,
        });
    }

    Ok(RekeyOutcome::Done(report))
}

fn record_target_rekey_result(
    space_id: &str,
    backend_id: &str,
    result: Result<RekeySpaceOutcome, RekeySpaceError>,
    space_reports: &mut Vec<Value>,
    primary_error: &mut Option<StoreError>,
) {
    match result {
        Ok(outcome) => {
            let in_use: Vec<Value> = outcome
                .epochs_in_use
                .iter()
                .map(|&(epoch, rows)| json!({ "epoch": epoch, "rows": rows }))
                .collect();
            let space_err = outcome
                .epochs_in_use
                .first()
                .map(|&(epoch, rows)| StoreError::EpochInUse { epoch, rows });
            let error_field = space_err.as_ref().map(|e| {
                let ce = command_error(e);
                json!({ "code": ce.code, "message": ce.message })
            });
            if let Some(e) = space_err
                && primary_error.is_none()
            {
                *primary_error = Some(e);
            }
            space_reports.push(json!({
                "space": space_id,
                "backend": backend_id,
                "allocatedEpoch": outcome.allocated_epoch,
                "intentEpoch": outcome.intent_epoch,
                "recoveredEpoch": outcome.recovered_epoch,
                "startedEpoch": outcome.started_epoch,
                "currentEpoch": outcome.current_epoch,
                "liveEpochs": outcome.live_epochs,
                "batchesRun": outcome.batches_run,
                "rowsRotated": outcome.rotated_rows,
                "remainingRows": outcome.remaining_rows,
                "completed": outcome.completed,
                "destructionCompleted": outcome.destruction_completed,
                "destroyedEpochs": outcome.destroyed_epochs,
                "epochsInUse": in_use,
                "uncertainDestroyedEpochs": outcome.uncertain_destroyed_epochs,
                "retiredEpochsKept": outcome.retired_epochs_kept.len(),
                "error": error_field,
            }));
        }
        Err(rekey_err) => {
            let partial = rekey_err.partial;
            let err = rekey_err.error;
            let in_use: Vec<Value> = partial
                .epochs_in_use
                .iter()
                .map(|&(epoch, rows)| json!({ "epoch": epoch, "rows": rows }))
                .collect();
            let ce = command_error(&err);
            space_reports.push(json!({
                "space": space_id,
                "backend": backend_id,
                "allocatedEpoch": partial.allocated_epoch,
                "intentEpoch": partial.intent_epoch,
                "recoveredEpoch": partial.recovered_epoch,
                "startedEpoch": partial.started_epoch,
                "currentEpoch": partial.current_epoch,
                "liveEpochs": partial.live_epochs,
                "batchesRun": partial.batches_run,
                "rowsRotated": partial.rotated_rows,
                "remainingRows": partial.remaining_rows,
                "completed": partial.completed,
                "destructionCompleted": partial.destruction_completed,
                "destroyedEpochs": partial.destroyed_epochs,
                "epochsInUse": in_use,
                "uncertainDestroyedEpochs": partial.uncertain_destroyed_epochs,
                "commitUnknown": partial.commit_unknown,
                "cleanupFailed": partial.cleanup_failed,
                "orphanedHandle": partial.orphaned_handle,
                "cleanupError": partial.cleanup_error,
                "retiredEpochsKept": partial.retired_epochs_kept.len(),
                "error": { "code": ce.code, "message": ce.message },
            }));
            if primary_error.is_none() {
                *primary_error = Some(err);
            }
        }
    }
}

fn verify_target_backend_certified(
    backend_id: &str,
    pool: &PgPool,
    keyring: &umbel_store_postgres::Keyring,
    required_scope: CertificationScope,
) -> Result<(), StoreError> {
    let server = pool.probe_server_info().map_err(|e| {
        annotate_backend_error(backend_id, "failed to probe PostgreSQL server identity", e)
    })?;
    check_server_support(&server, today_utc()).map_err(|e| {
        annotate_backend_error(backend_id, "unsupported PostgreSQL server version", e)
    })?;
    let _ = check_schema_version(pool).map_err(|e| {
        annotate_backend_error(backend_id, "PostgreSQL schema version check failed", e)
    })?;
    verify_backend_certification(pool, keyring, &server, required_scope)
        .map(|_| ())
        .map_err(|err| match err {
            CertFailure::Uncertified { reason } => StoreError::Invalid(format!(
                "{}: backend `{backend_id}` is not certified: {reason}",
                codes::STORE_BACKEND_UNCERTIFIED
            )),
            CertFailure::Tampered { reason } => StoreError::Corrupt(format!(
                "backend `{backend_id}` certification MAC verification failed: {reason}"
            )),
            CertFailure::KeyringUnavailable { reason } => {
                StoreError::Invalid(format!("{}: {reason}", codes::KEYRING_UNAVAILABLE))
            }
            CertFailure::Store(err) => err,
        })
}

/// Outcome of [`rotate_workspace_root_key`], preserving committed root-key details, committed
/// `state_lookup_prev` retirement, or unknown commit status when a subsequent step fails.
pub(crate) enum RootRotateOutcome {
    Done(Value),
    CommittedWithCleanupFailure { error: StoreError, data: Value },
    CommitUnknown { error: StoreError, data: Value },
    RollbackCleanupFailed { error: StoreError, data: Value },
    PreCommitFailureAfterStateRetirement { error: StoreError, data: Value },
    StateRetirementCommitUnknown { error: StoreError, data: Value },
}

/// Rotate the PostgreSQL keyring root key in the key service (`store-root-rotate`, phase 6
/// specification, sections 4.7, 5.3, 7.1 and 7.2).
///
/// Rewraps every `umbel_keyring.long_lived_keys` entry under the new root handle, clears
/// `last_verified_at`, schedules/destroys the old root handle, and coordinates `@state`'s
/// `state_lookup` key rotation & retention-gated `state_lookup_prev` retirement (#3756) so zero
/// `@state` lookup keys remain wrapped under the old root.
pub(crate) fn rotate_workspace_root_key(
    workspace: &Workspace,
    stores: &Hub,
    now_ms: i64,
) -> Result<RootRotateOutcome, StoreError> {
    let config = workspace.config();
    let Some(KeyringConfig::Postgres { connection, .. }) = config.backends.keyring.as_ref() else {
        return Err(StoreError::Invalid(
            "store-root-rotate requires a PostgreSQL keyring (`[keyring] kind = \"postgres\"`); \
             file keyrings have no key-service root key"
                .to_owned(),
        ));
    };

    let clock: Arc<dyn PgClock> = Arc::new(FixedClock::new(now_ms));
    let opened = open_keyring_with_clock(config, workspace.root(), false, clock)
        .map_err(map_keyring_unavailable)?;
    let pg_kr = opened
        .pg_keyring
        .as_ref()
        .ok_or_else(|| StoreError::Invalid("PostgreSQL keyring handle unavailable".to_owned()))?;
    let _ks = opened
        .key_service
        .as_ref()
        .ok_or_else(|| StoreError::Invalid("key service handle unavailable".to_owned()))?;

    // Check runtime-role keyring separation against every declared PostgreSQL content backend,
    // retaining `@state`'s context if configured, for `state_lookup_prev` retirement.
    let mut state_pool_opt: Option<PgPool> = None;
    if let Some(kr_pool) = opened.pg_pool.as_ref() {
        for backend in &config.backends.backends {
            let pool = connect_backend_runtime(config, workspace.root(), backend)?;
            check_separation_preserving_source(&pool, kr_pool)?;
            if config.backends.state.as_deref() == Some(backend.id.as_str()) {
                state_pool_opt = Some(pool);
            }
        }
    }
    let state = match config.backends.state.as_deref() {
        Some(id) => {
            let b_cfg = find_backend(config, id)?;
            let pool = match state_pool_opt {
                Some(pool) => pool,
                None => connect_backend_runtime(config, workspace.root(), b_cfg)?,
            };
            let naming_key = opened
                .keyring
                .load_long_lived_key(NAMING_KEY)
                .map_err(map_keyring_unavailable)?;
            let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
            let exists = space_schema_exists(&pool, &schema)?;
            let context = PgStateContext::new(
                pool.clone(),
                Arc::clone(&opened.keyring),
                id.to_owned(),
                schema,
                b_cfg.rotate_hours,
            );
            // Never replace the keys of an `@state` that a `store-move --state` is filling. One
            // that `store-init` has not created yet holds no move.
            if exists {
                context.deployment_registry().check_no_active_state_move()?;
            }
            Some((id, pool, context))
        }
        None => None,
    };

    let admin_cfg = admin_connect_config(
        workspace.root(),
        connection,
        30_000,
        config.store.lock_timeout_ms,
        "keyring",
    )?;
    let kr_admin = PgAdminConnection::connect(admin_cfg).map_err(map_keyring_unavailable)?;

    // Step 1 (#3756): if `state_lookup_prev` already exists from a prior rotation and
    // `deployment.state` is configured, try retiring it (reindexing surviving `@state` rows) once
    // `DEFAULT_STATE_LOOKUP_RETENTION_MS` (31 days) has elapsed BEFORE rotating the root key.
    // If still inside the 31-day retention window, leave it in place so root rotation still
    // succeeds and rewraps BOTH `state_lookup` and `state_lookup_prev` under the new root handle.
    let mut state_lookup_prev_retired = false;
    let mut state_lookup_prev_pending_retirement = false;
    let has_prev_before = pg_kr
        .load_long_lived(STATE_LOOKUP_PREV_KEY)
        .map_err(map_keyring_unavailable)?
        .is_some();
    if has_prev_before {
        if let Some((state_backend_id, state_pool, state_ctx)) = state {
            verify_target_backend_certified(
                state_backend_id,
                &state_pool,
                &opened.keyring,
                CertificationScope::Full,
            )?;
            let state_admin = PgStateKeyAdmin::new(state_ctx);
            match state_admin
                .retire_prev_state_lookup_key_detailed(&kr_admin, DEFAULT_STATE_LOOKUP_RETENTION_MS)
            {
                Ok(retired) => state_lookup_prev_retired = retired,
                Err(retire_err) if retire_err.commit_unknown => {
                    stores.pg_hub().refresh_keyring_if_open();
                    return Ok(RootRotateOutcome::StateRetirementCommitUnknown {
                        error: map_keyring_unavailable(retire_err.error),
                        data: json!({
                            "committed": false,
                            "commitUnknown": true,
                            "stateLookupRotated": false,
                            "stateLookupPrevRetired": "unknown",
                            "stateLookupPrevPendingRetirement": false,
                        }),
                    });
                }
                Err(retire_err)
                    if matches!(
                        retire_err.error,
                        StoreError::Conflict {
                            current: Some(ref msg),
                        } if msg.contains("must retain at least")
                    ) =>
                {
                    state_lookup_prev_pending_retirement = true;
                }
                Err(retire_err) => return Err(retire_err.error),
            }
        } else {
            state_lookup_prev_pending_retirement = true;
        }
    }

    let report_json = |report: &umbel_store_postgres::RootRotateReport,
                       pending_cleanup: bool,
                       state_lookup_prev_retired: bool,
                       state_lookup_prev_pending_before: bool| {
        let old_key_state = match report.previous_state {
            Some(KeyState::Active) => "active",
            Some(KeyState::Destroying) => "destroying",
            Some(KeyState::Destroyed) => "destroyed",
            None => "unknown",
        };
        json!({
            "committed": true,
            "pendingDestruction": pending_cleanup || report.previous_state != Some(KeyState::Destroyed),
            "oldHandle": report.previous_handle.as_str(),
            "newHandle": report.new_handle.as_str(),
            "oldKeyState": old_key_state,
            "rewrappedLongLived": report.rewrapped_count,
            "generation": report.generation,
            "rotatedAt": format_instant(report.rotated_at_ms),
            "stateLookupRotated": report.state_lookup_rotated,
            "stateLookupPrevRetired": state_lookup_prev_retired,
            "stateLookupPrevPendingRetirement": state_lookup_prev_pending_before || report.state_lookup_prev_pending,
        })
    };

    // Step 2: atomically rotate the root key, rewrap every `umbel_keyring.long_lived_keys` row,
    // clear `last_verified_at`, and (when `@state` is configured on PostgreSQL and no prior
    // `state_lookup_prev` is still pending retirement) rotate `state_lookup` -> `state_lookup_prev`
    // under the NEW root key inside the exact same PostgreSQL transaction (#3756).
    let rotate_state_lookup =
        config.backends.state.is_some() && !state_lookup_prev_pending_retirement;
    match pg_kr.rotate_root_key_with_options(&kr_admin, rotate_state_lookup) {
        Ok(report) => {
            stores.pg_hub().refresh_keyring_if_open();
            Ok(RootRotateOutcome::Done(report_json(
                &report,
                false,
                state_lookup_prev_retired,
                state_lookup_prev_pending_retirement,
            )))
        }
        Err(partial) => {
            let mapped_err = map_keyring_unavailable(partial.error);
            if let Some(committed) = partial.committed {
                stores.pg_hub().refresh_keyring_if_open();
                Ok(RootRotateOutcome::CommittedWithCleanupFailure {
                    error: mapped_err,
                    data: report_json(
                        &committed,
                        true,
                        state_lookup_prev_retired,
                        state_lookup_prev_pending_retirement,
                    ),
                })
            } else if partial.commit_unknown {
                if state_lookup_prev_retired {
                    stores.pg_hub().refresh_keyring_if_open();
                }
                Ok(RootRotateOutcome::CommitUnknown {
                    error: mapped_err,
                    data: json!({
                        "committed": "unknown",
                        "attemptedNewHandle": partial
                            .attempted_new_handle
                            .as_ref()
                            .map(umbel_store_postgres::KeyHandle::as_str),
                        "stateLookupPrevRetired": state_lookup_prev_retired,
                    }),
                })
            } else if let Some(orphaned) = partial.attempted_new_handle {
                if state_lookup_prev_retired {
                    stores.pg_hub().refresh_keyring_if_open();
                }
                Ok(RootRotateOutcome::RollbackCleanupFailed {
                    error: mapped_err,
                    data: json!({
                        "committed": false,
                        "commitUnknown": false,
                        "cleanupFailed": true,
                        "attemptedNewHandle": orphaned.as_str(),
                        "cleanupError": partial.cleanup_error,
                        "stateLookupPrevRetired": state_lookup_prev_retired,
                    }),
                })
            } else if state_lookup_prev_retired {
                stores.pg_hub().refresh_keyring_if_open();
                Ok(RootRotateOutcome::PreCommitFailureAfterStateRetirement {
                    error: mapped_err,
                    data: json!({
                        "committed": false,
                        "commitUnknown": false,
                        "stateLookupRotated": false,
                        "stateLookupPrevRetired": true,
                        "stateLookupPrevPendingRetirement": false,
                    }),
                })
            } else {
                Err(mapped_err)
            }
        }
    }
}

/// Verify a keyring backup copy (`store-keyring-verify`, phase 6 specification, sections 4.7, 7.1
/// and 7.2) and record `last_verified_at` on the live keyring ONLY when every key opens cleanly.
pub(crate) fn verify_workspace_keyring_copy(
    workspace: &Workspace,
    stores: &Hub,
    from: &str,
    now_ms: i64,
) -> Result<Value, StoreError> {
    let trimmed = from.trim();
    if trimmed.is_empty() {
        return Err(StoreError::Invalid(
            "`from` must be a path to a keyring backup copy".to_owned(),
        ));
    }
    let config = workspace.config();
    let kr_cfg = config.backends.keyring.as_ref().ok_or_else(|| {
        StoreError::Invalid("no [keyring] is configured in this workspace".to_owned())
    })?;

    let from_path = resolve_path(workspace.root(), trimmed);
    let clock: Arc<dyn PgClock> = Arc::new(FixedClock::new(now_ms));
    let opened = open_keyring_with_clock(config, workspace.root(), false, clock)
        .map_err(map_keyring_unavailable)?;
    let live_naming = opened
        .keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(map_keyring_unavailable)?;

    // Collect every live (non-destroyed) epoch currently recorded in the live keyring for every
    // declared PostgreSQL space AND `@state` (when configured) so an incomplete backup missing any
    // live epoch is refused.
    let mut expected_live_epochs = Vec::new();
    for space in &config.spaces {
        let backend_id = config.backends.backend_of(&space.id);
        if backend_id == EMBEDDED_BACKEND {
            continue;
        }
        let schema = SchemaName::for_space(&live_naming, space.id.as_str());
        let epochs = opened
            .keyring
            .backend()
            .list_epochs(backend_id, schema.as_str())
            .map_err(map_keyring_unavailable)?;
        for entry in epochs {
            if matches!(
                entry.state,
                EpochState::Created | EpochState::Current | EpochState::Retired
            ) {
                expected_live_epochs.push((
                    backend_id.to_owned(),
                    schema.as_str().to_owned(),
                    entry.epoch,
                ));
            }
        }
    }
    if let Some(state_backend_id) = config.backends.state.as_deref() {
        let state_schema = SchemaName::for_space(&live_naming, STATE_SPACE_NAME);
        let epochs = opened
            .keyring
            .backend()
            .list_epochs(state_backend_id, state_schema.as_str())
            .map_err(map_keyring_unavailable)?;
        for entry in epochs {
            if matches!(
                entry.state,
                EpochState::Created | EpochState::Current | EpochState::Retired
            ) {
                expected_live_epochs.push((
                    state_backend_id.to_owned(),
                    state_schema.as_str().to_owned(),
                    entry.epoch,
                ));
            }
        }
    }

    let (kind, report) =
        match kr_cfg {
            KeyringConfig::Files => {
                let live_dir = workspace.root().join("state").join("keys").join("keyring");
                let files_kr = opened.files_keyring.as_ref().ok_or_else(|| {
                    StoreError::Invalid("file keyring handle unavailable".to_owned())
                })?;
                let report = verify_files_keyring_copy(
                    &from_path,
                    &live_dir,
                    files_kr,
                    &live_naming,
                    &expected_live_epochs,
                )?;
                ("files", report)
            }
            KeyringConfig::Postgres { .. } => {
                let ks = opened.key_service.as_ref().ok_or_else(|| {
                    StoreError::Invalid("key service handle unavailable".to_owned())
                })?;
                if is_toml_connection_file(&from_path) {
                    let copy_conn = load_backup_connection_toml(&from_path)?;
                    let copy_cfg = runtime_connect_config(
                        workspace.root(),
                        &copy_conn,
                        4,
                        15_000,
                        config.store.lock_timeout_ms,
                        "keyring-backup",
                    )?;
                    let copy_pool = PgPool::connect_runtime(copy_cfg)?;
                    let live_ctx = opened
                        .pg_keyring
                        .as_ref()
                        .ok_or_else(|| {
                            StoreError::Invalid("PostgreSQL keyring handle unavailable".to_owned())
                        })?
                        .live_verify_context()
                        .map_err(map_keyring_unavailable)?;
                    // `verify_pg_keyring_pool` compares `pg_control_system().system_identifier`
                    // inside the exact same `REPEATABLE READ` transaction that reads all backup rows,
                    // refusing self-verification even across pool reconnects.
                    let report = verify_pg_keyring_pool(
                        &copy_pool,
                        ks.as_ref(),
                        &live_naming,
                        &expected_live_epochs,
                        &live_ctx,
                    )
                    .map_err(map_keyring_unavailable)?;
                    ("postgres-pool", report)
                } else {
                    let live_ctx = opened
                        .pg_keyring
                        .as_ref()
                        .ok_or_else(|| {
                            StoreError::Invalid("PostgreSQL keyring handle unavailable".to_owned())
                        })?
                        .live_verify_context()
                        .map_err(map_keyring_unavailable)?;
                    let report = verify_pg_keyring_dump(
                        &from_path,
                        ks.as_ref(),
                        &live_naming,
                        &expected_live_epochs,
                        &live_ctx,
                    )
                    .map_err(map_keyring_unavailable)?;
                    ("postgres-dump", report)
                }
            }
        };

    // Only mark `last_verified_at` inside the committing transaction/lock if the live keyring's
    // root handle, generation, and live key inventory STILL match what was just verified.
    opened
        .keyring
        .backend()
        .record_backup_verified_if_current(now_ms, &report.snapshot())
        .map_err(map_keyring_unavailable)?;
    stores.pg_hub().refresh_keyring_if_open();

    Ok(json!({
        "kind": kind,
        "verified": true,
        "verifiedAt": format_instant(now_ms),
        "namingMatchesLive": report.naming_matches_live,
        "longLivedVerified": report.long_lived_verified,
        "epochKeysVerified": report.epoch_keys_verified,
        "periodKeysChecked": report.period_keys_checked,
        "pendingDestructionsChecked": report.pending_destructions_checked,
        "rootHandle": report.root_key_handle,
    }))
}

fn is_toml_connection_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("toml"))
}

fn line_col_of_offset(src: &str, offset: usize) -> (usize, usize) {
    let clamped = offset.min(src.len());
    let prefix = &src[..clamped];
    let line = prefix.bytes().filter(|&b| b == b'\n').count() + 1;
    let col = match prefix.rfind('\n') {
        Some(nl) => prefix[nl + 1..].chars().count() + 1,
        None => prefix.chars().count() + 1,
    };
    (line, col)
}

const MAX_BACKUP_CONN_TOML_BYTES: u64 = 64 * 1024;

fn read_regular_config_capped(path: &Path, max_bytes: u64) -> Result<String, StoreError> {
    let bytes = umbel_store_postgres::read_regular_file_capped(
        path,
        max_bytes,
        "keyring backup connection file",
    )?;
    String::from_utf8(bytes).map_err(|_| {
        StoreError::Invalid(format!(
            "keyring backup connection file `{}` is not valid UTF-8",
            path.display()
        ))
    })
}

fn load_backup_connection_toml(path: &Path) -> Result<Connection, StoreError> {
    let raw = read_regular_config_capped(path, MAX_BACKUP_CONN_TOML_BYTES)?;
    let val: toml::Value = toml::from_str(&raw).map_err(|e| {
        // Never interpolate `toml::de::Error`'s Display form: it prints the offending source
        // line, which may contain a database password or credential path. Report only the file
        // and line/column position.
        let loc = e
            .span()
            .map(|span| {
                let (line, col) = line_col_of_offset(&raw, span.start);
                format!(" at line {line}, column {col}")
            })
            .unwrap_or_default();
        StoreError::Invalid(format!(
            "invalid TOML syntax in keyring backup connection file `{}`{loc}",
            path.display()
        ))
    })?;
    let table = val
        .get("keyring")
        .and_then(|k| k.as_table())
        .or_else(|| val.as_table())
        .ok_or_else(|| {
            StoreError::Invalid(format!(
                "keyring backup connection file `{}` must contain a connection table",
                path.display()
            ))
        })?;
    Connection::from_toml(table, "keyring-backup").map_err(|e| {
        StoreError::Invalid(format!(
            "invalid connection settings in `{}`: {e}",
            path.display()
        ))
    })
}

pub(crate) fn annotate_backend_error(
    backend_id: &str,
    context: &str,
    err: StoreError,
) -> StoreError {
    match err {
        StoreError::Invalid(msg) => {
            if let Some(rest) = msg.strip_prefix(crate::store::codes::KEYRING_UNAVAILABLE) {
                let rest = rest.trim_start_matches(':').trim_start();
                StoreError::Invalid(format!(
                    "{}: {context} (`backends.{backend_id}`): {rest}",
                    crate::store::codes::KEYRING_UNAVAILABLE
                ))
            } else {
                StoreError::Invalid(format!("{context} (`backends.{backend_id}`): {msg}"))
            }
        }
        StoreError::Corrupt(msg) => {
            StoreError::Corrupt(format!("{context} (`backends.{backend_id}`): {msg}"))
        }
        StoreError::Io(msg) => {
            StoreError::Io(format!("{context} (`backends.{backend_id}`): {msg}"))
        }
        // Preserve `Unavailable`, `Busy`, etc. verbatim so retryability and exact error codes
        // are not downgraded.
        other => other,
    }
}
