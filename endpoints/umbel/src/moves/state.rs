//! `store-move --state --to <backend>`: migrate single-machine host state (`state/keys/`,
//! journal, event streams, cursors, shared SQLite stores, usage) into a PostgreSQL `@state`
//! schema and PostgreSQL keyring, verifying per-store counts and canonical SHA-256 digests before
//! deleting local copies (keys LAST) and any `moved.json` (phase 6 specification, section 6.4).

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::{Value, json};
use umbel_store::StoreError;
use umbel_store::conformance::CertificationScope;
use umbel_store::state::{EventLog, KeyStore, Projection, StateError};
use umbel_store_embedded::state::{STATE_MOVE_MARKER_REL, try_lock_no_single_serve};
use umbel_store_postgres::{
    NAMING_KEY, PgStateContext, PgStateStores, STATE_SPACE_NAME, SchemaName, check_schema_version,
    check_server_support, encode_hex, fill_random, space_schema_exists, today_utc,
};
use zeroize::Zeroizing;

use crate::backends::cert::{CertFailure, verify_backend_certification};
use crate::backends::postgres::{
    check_separation_preserving_source, connect_backend_runtime, find_backend,
    map_keyring_unavailable, open_keyring,
};
use crate::backends::state::{HOST_KEY_NAMES, check_local_state_empty};
use crate::events::HostProjection;
use crate::workspace::{KeyringConfig, Layout, Workspace, read_key};

#[cfg(feature = "auth")]
use umbel_store::state::TaskRecord;
#[cfg(feature = "auth")]
use umbel_store_postgres::StoredLoginRecord;

#[cfg(all(feature = "auth", windows))]
use super::inventory::delete_frozen_sqlite_stores_windows;
#[cfg(feature = "auth")]
use super::inventory::{FrozenSqliteStores, lock_layout_sqlite_store};
#[cfg(any(unix, windows))]
use super::inventory::{
    capture_auxiliary_file_identities, capture_verified_sqlite_sidecar_identities,
    verify_surviving_cleanup_files,
};
use super::inventory::{
    delete_verified_local_state_keys_last, hash_verified_source_files, inventory_local_state,
    recover_staged_unlinks_for_receipt, reject_journal_ahead, verify_surviving_source_files,
};
use super::state_abort::{
    MovePhase, StateCutoverMarker, StateMoveMarker, StreamHasher, acquire_state_move_lock,
    acquire_workspace_lock_nofollow, compute_receipt_digest, cutover_marker_present, digest_json,
    has_matching_cutover_marker, map_state, preflight_local_keys, read_move_marker,
    remove_file_if_exists, sha256_hex, sweep_staged_marker_temps, sync_dir, sync_move_marker_dirs,
    validate_state_and_locks_dir, verify_equal, write_cutover_marker, write_move_marker,
};
use super::verify::{
    copy_and_verify_cursors, migrated_key_digests_from_marker, read_local_cursors,
    verify_local_event_streams_before_catchup, verify_local_event_streams_to_eof,
    verify_local_journal_files_to_eof, verify_retained_events_match_journal_projection,
};
#[cfg(feature = "auth")]
use super::verify::{decision_digest_value, task_digest_value, to_stored_login};

/// Migrate all local host state of a `single`-instance workspace into `target_backend`'s `@state`
/// schema and PostgreSQL keyring while holding exclusive local and SQLite write guards.
///
/// Persists a durable `state/state-move.json` intent BEFORE reserving `@state` with `move:<id>`,
/// writes a mirror-authenticated `move-receipt:<id>` to `@state` after verification, and resumes
/// safely across copy, verification, and cleanup. Unlinks ONLY allow-listed verified files with
/// `state/keys/` LAST. Never logs or returns key bytes or credentials.
pub(crate) fn move_state_to_backend(
    workspace: &Workspace,
    target_backend: &str,
) -> Result<Value, StoreError> {
    if workspace.is_shared_deployment() {
        return Err(StoreError::Invalid(
            "workspace already uses deployment.instances = \"shared\"; run `store-move --state` while `deployment.instances = \"single\"` before switching to `shared`"
                .to_owned(),
        ));
    }
    let config = workspace.config();
    let root = workspace.root();
    if !matches!(
        config.backends.keyring,
        Some(KeyringConfig::Postgres { .. })
    ) {
        return Err(StoreError::Invalid(
            "store-move --state requires [keyring] kind = \"postgres\" (D149)".to_owned(),
        ));
    }

    let layout = workspace.layout();
    let declared_spaces: Vec<String> = workspace
        .spaces()
        .iter()
        .map(|s| s.id.to_string())
        .collect();

    // Acquire exclusive local migration guards BEFORE inspecting or exporting any source store:
    // 1. `state/lock` blocks journal appends & event rebuilds.
    // 2. `state/locks/single-serve.lock` (exclusive) refuses while any `single`-mode server runs.
    // 3. `state/locks/state-move.lock` blocks local state writers and concurrent moves.
    // 4. `SqliteWriteFreeze` (`BEGIN IMMEDIATE`) blocks writers on every existing SQLite store.
    validate_state_and_locks_dir(&layout.state_dir())?;
    let _workspace_lock =
        acquire_workspace_lock_nofollow(&layout.state_dir(), config.journal.lock_timeout_ms)?;
    let _single_serve_lock = try_lock_no_single_serve(&layout.state_dir()).map_err(map_state)?;
    let _move_lock = acquire_state_move_lock(&layout.state_dir())?;
    sweep_staged_marker_temps(&layout.state_dir())?;
    #[cfg(feature = "auth")]
    super::inventory::validate_sqlite_freeze_paths_nofollow(layout)?;
    #[cfg(feature = "auth")]
    let mut sqlite_freezes = freeze_local_sqlite_stores(layout, config.store.lock_timeout_ms)?;

    // 1. Verify target backend: reachable, supported PG, least-privilege role, session pooling,
    //    current schema version, separate PG keyring, Full certification, initialized `@state`.
    let backend = find_backend(config, target_backend)?;
    let pool = connect_backend_runtime(config, root, backend)?;
    let server = pool.probe_server_info()?;
    check_server_support(&server, today_utc())?;
    let role_report = pool.check_runtime_role()?;
    if !role_report.is_ok() {
        return Err(StoreError::Invalid(format!(
            "runtime role `{}` on backend `{target_backend}` is over-privileged: {}",
            backend.connection.user,
            role_report.violations().join("; ")
        )));
    }
    pool.check_pooling()?;
    let _ = check_schema_version(&pool)?;

    let opened_kr = open_keyring(config, root, false).map_err(map_keyring_unavailable)?;
    let Some(kr_pool) = &opened_kr.pg_pool else {
        return Err(StoreError::Invalid(
            "store-move --state requires a PostgreSQL keyring".to_owned(),
        ));
    };
    check_separation_preserving_source(&pool, kr_pool)?;
    let (target_sys_id, target_db) = pool.probe_database_identity()?;
    let (kr_sys_id, kr_db) = kr_pool.probe_database_identity()?;
    verify_backend_certification(&pool, &opened_kr.keyring, &server, CertificationScope::Full)
        .map_err(|err| match err {
            CertFailure::Uncertified { reason } => StoreError::Invalid(format!(
                "{}: {reason}",
                crate::store::codes::STORE_BACKEND_UNCERTIFIED
            )),
            CertFailure::Tampered { reason } => StoreError::Corrupt(reason),
            CertFailure::KeyringUnavailable { reason } => StoreError::Invalid(format!(
                "{}: {reason}",
                crate::store::codes::KEYRING_UNAVAILABLE
            )),
            CertFailure::Store(err) => err,
        })?;

    let naming_key = opened_kr
        .keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(map_keyring_unavailable)?;
    let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
    if !space_schema_exists(&pool, &state_schema)? {
        return Err(StoreError::Invalid(format!(
            "{}: @state schema `{}` is not initialized on backend `{target_backend}`",
            crate::store::codes::STORE_SCHEMA_OUTDATED,
            state_schema.as_str()
        )));
    }

    // Production move always runs in `StateClockMode::Database`; import methods preserve original
    // timestamps directly without synthetic clocks.
    let ctx = PgStateContext::new(
        pool,
        Arc::clone(&opened_kr.keyring),
        backend.id.clone(),
        state_schema.clone(),
        backend.rotate_hours,
    );
    let key_admin = ctx.key_admin();
    // Use the strictly read-only epoch verifier during preflight so a malformed marker,
    // mismatched destination, reservation conflict, or cleanup-only resume never triggers
    // pending key destructions before marker identity and receipt disposition are established.
    key_admin.verify_current_epoch_readonly()?;

    // Hold an exclusive destination state-move advisory lock BEFORE persisting fresh local intent
    // (`state/state-move.json`) so a contending fresh run from another workspace copy fails closed
    // without leaving a local marker that would block `single`-mode startup (Astra B4 + Opus I3),
    // while still writing fresh intent before the first durable remote reservation.
    let _dest_move_op_lease = key_admin.acquire_state_move_op_lease()?;

    // Read existing durable move marker if resuming, or create and fsync local intent BEFORE
    // reserving PostgreSQL so a crash never strands a non-expiring remote reservation with an
    // unknown move_id.
    let (mut marker, existed_locally) = match read_move_marker(&layout.state_dir())? {
        Some(existing) => {
            if existing.phase != MovePhase::Cleanup && cutover_marker_present(&layout.state_dir())?
            {
                return Err(StoreError::Conflict {
                    current: Some(
                        "host state has already been moved to a shared backend (`state/state-moved.json` exists); switch `deployment.instances = \"shared\"` instead of re-running `store-move --state`"
                            .to_owned(),
                    ),
                });
            }
            if existing.target != target_backend
                || existing.schema != state_schema.as_str()
                || existing.target_system_id.is_empty()
                || existing.target_database.is_empty()
                || existing.keyring_system_id.is_empty()
                || existing.keyring_database.is_empty()
                || existing.target_system_id != target_sys_id
                || existing.target_database != target_db
                || existing.keyring_system_id != kr_sys_id
                || existing.keyring_database != kr_db
            {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "state/state-move.json belongs to backend `{}` (schema `{}`, target `{}`/`{}`, keyring `{}`/`{}`), not `{target_backend}` (`{}`, target `{target_sys_id}`/`{target_db}`, keyring `{kr_sys_id}`/`{kr_db}`)",
                        existing.target,
                        existing.schema,
                        existing.target_system_id,
                        existing.target_database,
                        existing.keyring_system_id,
                        existing.keyring_database,
                        state_schema.as_str(),
                    )),
                });
            }
            if existing.phase == MovePhase::Copy {
                sync_move_marker_dirs(&layout.state_dir())?;
            }
            (existing, true)
        }
        None => {
            if cutover_marker_present(&layout.state_dir())? {
                return Err(StoreError::Conflict {
                    current: Some(
                        "host state has already been moved to a shared backend (`state/state-moved.json` exists); switch `deployment.instances = \"shared\"` instead of re-running `store-move --state`"
                            .to_owned(),
                    ),
                });
            }
            // Inventory every removable file, validate local host-key sizes, and verify build
            // capability BEFORE persisting local intent or reserving target `@state`.
            let inv = inventory_local_state(layout, &declared_spaces)?;
            preflight_local_keys(layout)?;
            #[cfg(not(feature = "auth"))]
            super::inventory::refuse_unverifiable_sqlite_without_auth(
                &layout.state_dir(),
                Some(&inv.non_key_files),
            )?;
            let mut rand = [0u8; 16];
            fill_random(&mut rand)?;
            let fresh = StateMoveMarker {
                move_id: encode_hex(&rand),
                target: target_backend.to_owned(),
                schema: state_schema.as_str().to_owned(),
                target_system_id: target_sys_id.clone(),
                target_database: target_db.clone(),
                keyring_system_id: kr_sys_id.clone(),
                keyring_database: kr_db.clone(),
                phase: MovePhase::Copy,
                receipt_digest: None,
                verified_non_key_files: inv.non_key_files,
                verified_key_files: inv.key_files,
                verified_file_digests: BTreeMap::new(),
                verified_cleanup_inodes: BTreeMap::new(),
                counts: None,
                digests: None,
            };
            // Persist local intent and fsync `state/` BEFORE calling PostgreSQL `reserve_for_state_move`.
            write_move_marker(&layout.state_dir(), &fresh)?;
            (fresh, false)
        }
    };

    // If a crash occurred after `record_state_move_receipt` committed in PostgreSQL and before
    // `state/state-move.json` transitioned from `copy` to `cleanup`, enter cleanup directly.
    let enter_cleanup_via_receipt = match marker.phase {
        MovePhase::Cleanup => true,
        MovePhase::Copy => {
            existed_locally
                && key_admin
                    .inspect_state_move_ownership(&marker.move_id)?
                    .receipt_exists_for_us
        }
    };

    let (resumed, counts, digests, verified_inodes, cleanup_fence) = if enter_cleanup_via_receipt {
        reject_journal_ahead(layout)?;
        // Cleanup-phase resumption requires all receipt-bound marker fields, recomputes the
        // canonical digest, verifies PostgreSQL's `move-receipt:<id>`, and checks every surviving
        // local file and SQLite store before deleting anything.
        if marker.target_system_id != target_sys_id
            || marker.target_database != target_db
            || marker.keyring_system_id != kr_sys_id
            || marker.keyring_database != kr_db
        {
            return Err(StoreError::Corrupt(
                "state/state-move.json has mismatched target or keyring identity".to_owned(),
            ));
        }
        let receipt_digest = marker.receipt_digest.as_deref().ok_or_else(|| {
            StoreError::Corrupt(
                "state/state-move.json is missing its target receiptDigest for a committed move-receipt"
                    .to_owned(),
            )
        })?;
        let counts = marker.counts.clone().ok_or_else(|| {
            StoreError::Corrupt(
                "state/state-move.json is missing verified counts for cleanup".to_owned(),
            )
        })?;
        let digests = marker.digests.clone().ok_or_else(|| {
            StoreError::Corrupt(
                "state/state-move.json is missing verified digests for cleanup".to_owned(),
            )
        })?;
        let recomputed = compute_receipt_digest(
            &marker.move_id,
            &marker.target,
            &marker.target_system_id,
            &marker.target_database,
            &marker.keyring_system_id,
            &marker.keyring_database,
            &marker.schema,
            &counts,
            &digests,
            &marker.verified_non_key_files,
            &marker.verified_key_files,
            &marker.verified_file_digests,
            &marker.verified_cleanup_inodes,
        );
        if recomputed != receipt_digest {
            return Err(StoreError::Corrupt(format!(
                "state/state-move.json failed receipt integrity check ({recomputed} != {receipt_digest}); refusing to delete local state"
            )));
        }
        // Require `sealed:` on the keyring until a matching durable `state/state-moved.json` proves
        // local deletion already finished and reservation release may have happened (Astra B3).
        let expected_keys = migrated_key_digests_from_marker(
            &marker.verified_key_files,
            &marker.verified_file_digests,
        )?;
        let require_sealed =
            !has_matching_cutover_marker(&layout.state_dir(), &marker, &expected_keys)?;
        let cleanup_fence =
            key_admin.acquire_cleanup_fence(&marker.move_id, &recomputed, require_sealed)?;
        umbel_store_postgres::verify_migrated_keys_in_keyring_map(
            &ctx,
            &expected_keys,
            "state/state-move.json",
        )?;
        // Only AFTER verifying the PostgreSQL receipt and keyring, recover any interrupted `.umbel-unlink-*`
        // staging directories so restored verified files re-enter the verification pipeline and
        // mismatched staged files are preserved with `Conflict`.
        let restored_sqlite = recover_staged_unlinks_for_receipt(
            layout,
            &declared_spaces,
            &marker.verified_non_key_files,
            &marker.verified_key_files,
            &marker.verified_cleanup_inodes,
        )?;
        #[cfg(feature = "auth")]
        if restored_sqlite {
            // Lock ONLY newly restored SQLite stores without re-locking already-frozen handles
            // (which would contend with this process's own `BEGIN IMMEDIATE` transactions).
            freeze_missing_local_sqlite_stores(
                &mut sqlite_freezes,
                layout,
                config.store.lock_timeout_ms,
            )?;
        }
        #[cfg(not(feature = "auth"))]
        let _ = restored_sqlite;
        let mut verified_inodes =
            verify_surviving_source_files(&layout.state_dir(), &marker.verified_file_digests)?;
        #[cfg(feature = "auth")]
        verify_surviving_sqlite_stores(layout, &sqlite_freezes, &digests)?;
        #[cfg(all(feature = "auth", any(unix, windows)))]
        let frozen_inodes = sqlite_freezes.verified_inodes();
        #[cfg(all(not(feature = "auth"), any(unix, windows)))]
        let frozen_inodes: BTreeMap<String, (i128, i128)> = BTreeMap::new();
        #[cfg(any(unix, windows))]
        {
            verified_inodes.extend(frozen_inodes.iter().map(|(k, v)| (k.clone(), *v)));
            if !marker.verified_cleanup_inodes.is_empty() {
                verified_inodes.extend(verify_surviving_cleanup_files(
                    &layout.state_dir(),
                    &marker.verified_cleanup_inodes,
                    &marker.verified_non_key_files,
                    &frozen_inodes,
                )?);
            }
            let _ = capture_verified_sqlite_sidecar_identities(
                &layout.state_dir(),
                &frozen_inodes,
                &frozen_inodes,
                &mut verified_inodes,
            )?;
        }
        #[cfg(not(feature = "auth"))]
        super::inventory::refuse_unverifiable_sqlite_without_auth(
            &layout.state_dir(),
            Some(&marker.verified_non_key_files),
        )?;
        if marker.phase != MovePhase::Cleanup {
            marker.phase = MovePhase::Cleanup;
            write_move_marker(&layout.state_dir(), &marker)?;
        }
        (true, counts, digests, verified_inodes, cleanup_fence)
    } else {
        // Copy phase: verify pre-copy inventory, local host-key bounds, and build capability
        // BEFORE reserving `@state` on EVERY attempt (both fresh and resumed `copy` markers).
        let pre_inv = inventory_local_state(layout, &declared_spaces)?;
        preflight_local_keys(layout)?;
        #[cfg(not(feature = "auth"))]
        super::inventory::refuse_unverifiable_sqlite_without_auth(
            &layout.state_dir(),
            Some(&pre_inv.non_key_files),
        )?;
        let _ = pre_inv;
        let (remote_resumed, attempt_token) = match key_admin
            .reserve_for_state_move(&marker.move_id)
        {
            Ok(val) => val,
            Err(err @ StoreError::Conflict { .. }) => {
                // Astra #2: only clear `state/state-move.json` after an authority-verified
                // inspection proves absence on both authoritative `@state` and the bound keyring.
                let ownership = key_admin.inspect_state_move_ownership(&marker.move_id).map_err(
                    |inspect_err| match inspect_err {
                        StoreError::Unavailable { retryable } => StoreError::Unavailable { retryable },
                        StoreError::Busy => StoreError::Busy,
                        other => StoreError::Conflict {
                            current: Some(format!(
                                "{err}; preserving state/state-move.json because authoritative @state ownership could not be verified ({other})"
                            )),
                        },
                    },
                )?;
                if !ownership.state_reserved_by_us
                    && !ownership.keyring_reserved_by_us
                    && !ownership.receipt_exists_for_us
                {
                    let marker_path = layout.state_dir().join(STATE_MOVE_MARKER_REL);
                    remove_file_if_exists(&marker_path).map_err(|rm_err| {
                        StoreError::Io(format!(
                            "failed to remove {} after target reservation conflict ({err}): {rm_err}",
                            marker_path.display()
                        ))
                    })?;
                    sync_dir(&layout.state_dir()).map_err(|sync_err| {
                        StoreError::Io(format!(
                            "failed to sync {} after removing {} for target reservation conflict ({err}): {sync_err}",
                            layout.state_dir().display(),
                            marker_path.display()
                        ))
                    })?;
                }
                return Err(err);
            }
            Err(err) => return Err(err),
        };
        let resumed = existed_locally || remote_resumed;
        // Now that marker identity, receipt disposition, and target reservation ownership are
        // verified, complete full epoch verification before writing to `@state`.
        key_admin.verify_current_epoch()?;

        let projection: Arc<dyn Projection> = Arc::new(HostProjection);
        // Pin one authority-verified dedicated connection across destination copy, verification,
        // and receipt commit so a pool spanning primaries can never verify one primary and publish
        // the receipt to another (Class 2).
        let pinned = key_admin.pin_authority_connection()?;
        let pg = pinned.state_stores(&marker.move_id, &attempt_token, Arc::clone(&projection));

        // 2. Copy & verify journal + per-space event streams (streaming SHA-256).
        let (journal_count, journal_digest, events_count, events_digest) =
            copy_and_verify_journal_and_events(workspace, &declared_spaces, &pg)?;

        // 3. Copy & verify cursors (`state/spaces/<space>/cursors/*.json`).
        let (cursors_count, cursors_digest) =
            copy_and_verify_cursors(layout, &declared_spaces, &pg)?;

        // 4. Copy & verify SQLite shared stores directly from the frozen `BEGIN IMMEDIATE` handles.
        #[cfg(feature = "auth")]
        let sqlite_summary = copy_and_verify_sqlite_stores(&pg, &sqlite_freezes)?;
        #[cfg(not(feature = "auth"))]
        {
            super::inventory::refuse_unverifiable_sqlite_without_auth(&layout.state_dir(), None)?;
            super::verify::verify_pg_sqlite_tables_empty_without_auth(&pg)?;
        }

        // 5. Copy & verify host keys (`state/keys/<name>.key` -> PG keyring `host:<name>`) LAST.
        let (keys_count, keys_digest, imported_key_digests) =
            copy_and_verify_keys(layout, &pg, &marker.move_id, &attempt_token)?;

        // 6. Capture FINAL inventory + digests + OS identities before final verification.
        let final_inv = inventory_local_state(layout, &declared_spaces)?;
        #[cfg_attr(not(any(unix, windows)), allow(unused_mut))]
        let (file_digests, mut verified_inodes) = hash_verified_source_files(
            &layout.state_dir(),
            &final_inv.non_key_files,
            &final_inv.key_files,
        )?;
        for (rel, imported_sha) in &imported_key_digests {
            if file_digests.get(rel) != Some(imported_sha) {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "local host key `state/{rel}` changed between import and cleanup verification; refusing to delete local state"
                    )),
                });
            }
        }
        verify_local_state_unchanged(
            workspace,
            &declared_spaces,
            &keys_digest,
            &journal_digest,
            &events_digest,
            &cursors_digest,
            #[cfg(feature = "auth")]
            &sqlite_freezes,
            #[cfg(feature = "auth")]
            &sqlite_summary,
        )?;
        let reverified_inodes = verify_surviving_source_files(&layout.state_dir(), &file_digests)?;
        if reverified_inodes != verified_inodes {
            return Err(StoreError::Conflict {
                current: Some(
                    "local state file identity changed during final verification; refusing to delete local state"
                        .to_owned(),
                ),
            });
        }
        #[cfg(all(feature = "auth", any(unix, windows)))]
        let frozen_inodes = sqlite_freezes.verified_inodes();
        #[cfg(all(not(feature = "auth"), any(unix, windows)))]
        let frozen_inodes: BTreeMap<String, (i128, i128)> = BTreeMap::new();
        #[cfg(any(unix, windows))]
        let verified_cleanup_inodes = {
            let (aux_inodes, mut map) =
                capture_auxiliary_file_identities(&layout.state_dir(), &final_inv.non_key_files)?;
            verified_inodes.extend(aux_inodes.iter().map(|(k, v)| (k.clone(), *v)));
            verified_inodes.extend(frozen_inodes.iter().map(|(k, v)| (k.clone(), *v)));
            let all_bases = verified_inodes.clone();
            map.extend(capture_verified_sqlite_sidecar_identities(
                &layout.state_dir(),
                &all_bases,
                &frozen_inodes,
                &mut verified_inodes,
            )?);
            map
        };
        #[cfg(not(any(unix, windows)))]
        let verified_cleanup_inodes: BTreeMap<String, [String; 3]> = BTreeMap::new();

        #[cfg(feature = "auth")]
        let (counts, digests) = (
            json!({
                "keys": keys_count,
                "journal": journal_count,
                "events": events_count,
                "cursors": cursors_count,
                "nonces": sqlite_summary.nonces_count,
                "limitHits": sqlite_summary.limit_hits_count,
                "limitBytes": sqlite_summary.limit_bytes_count,
                "decisions": sqlite_summary.decisions_count,
                "logins": sqlite_summary.logins_count,
                "tasks": sqlite_summary.tasks_count,
                "usageRecords": sqlite_summary.usage_records_count,
                "usageDrops": sqlite_summary.usage_drops_count,
            }),
            json!({
                "keys": keys_digest,
                "journal": journal_digest,
                "events": events_digest,
                "cursors": cursors_digest,
                "nonces": sqlite_summary.nonces_digest,
                "limits": sqlite_summary.limits_digest,
                "person": sqlite_summary.person_digest,
                "tasks": sqlite_summary.tasks_digest,
                "usage": sqlite_summary.usage_digest,
                "usageDrops": sqlite_summary.usage_drops_digest,
                "usageHighWaterSeq": sqlite_summary.usage_high_water_seq,
            }),
        );

        #[cfg(not(feature = "auth"))]
        let (counts, digests) = (
            json!({
                "keys": keys_count,
                "journal": journal_count,
                "events": events_count,
                "cursors": cursors_count,
            }),
            json!({
                "keys": keys_digest,
                "journal": journal_digest,
                "events": events_digest,
                "cursors": cursors_digest,
            }),
        );

        // Durable cutover boundary:
        // 1. Persist verified inventory/digests into `state/state-move.json` (`phase = "copy"`)
        //    before committing the PostgreSQL receipt, so interrupted runs verify & finish cleanup.
        // 2. Commit the mirror-authenticated insert-once target receipt in PostgreSQL.
        // 3. Advance `state/state-move.json` to `phase = "cleanup"`.
        let receipt_digest = compute_receipt_digest(
            &marker.move_id,
            target_backend,
            &target_sys_id,
            &target_db,
            &kr_sys_id,
            &kr_db,
            state_schema.as_str(),
            &counts,
            &digests,
            &final_inv.non_key_files,
            &final_inv.key_files,
            &file_digests,
            &verified_cleanup_inodes,
        );
        marker.target_system_id = target_sys_id.clone();
        marker.target_database = target_db.clone();
        marker.keyring_system_id = kr_sys_id.clone();
        marker.keyring_database = kr_db.clone();
        marker.receipt_digest = Some(receipt_digest.clone());
        marker.verified_non_key_files = final_inv.non_key_files;
        marker.verified_key_files = final_inv.key_files;
        marker.verified_file_digests = file_digests;
        marker.verified_cleanup_inodes = verified_cleanup_inodes;
        marker.counts = Some(counts.clone());
        marker.digests = Some(digests.clone());
        write_move_marker(&layout.state_dir(), &marker)?;

        let migrated_keys = migrated_key_digests_from_marker(
            &marker.verified_key_files,
            &marker.verified_file_digests,
        )?;
        key_admin.record_state_move_receipt(
            &pinned,
            &marker.move_id,
            &attempt_token,
            &receipt_digest,
            &migrated_keys,
        )?;
        // Acquire the `require_sealed = true` cleanup fence and verify migrated host keys BEFORE
        // writing `phase = "cleanup"` so a refusal never advances the marker (Astra B3 + B6).
        let cleanup_fence =
            key_admin.acquire_cleanup_fence(&marker.move_id, &receipt_digest, true)?;
        umbel_store_postgres::verify_migrated_keys_in_keyring_map(
            &ctx,
            &migrated_keys,
            "state/state-move.json",
        )?;

        marker.phase = MovePhase::Cleanup;
        write_move_marker(&layout.state_dir(), &marker)?;
        (resumed, counts, digests, verified_inodes, cleanup_fence)
    };

    // 7. Delete verified local state (keys LAST) while holding `cleanup_fence`.
    let migrated_keys = migrated_key_digests_from_marker(
        &marker.verified_key_files,
        &marker.verified_file_digests,
    )?;
    #[cfg(all(feature = "auth", windows))]
    delete_frozen_sqlite_stores_windows(layout, sqlite_freezes, &marker.verified_non_key_files)?;
    #[cfg(all(feature = "auth", not(unix), not(windows)))]
    drop(sqlite_freezes);
    delete_verified_local_state_keys_last(
        layout,
        &declared_spaces,
        &marker.verified_non_key_files,
        &marker.verified_key_files,
        &verified_inodes,
    )?;
    #[cfg(all(feature = "auth", unix))]
    drop(sqlite_freezes);

    // Confirm local state is clear (other than `state/state-move.json`) before releasing the
    // `@state` move reservation.
    let remaining: Vec<String> = check_local_state_empty(root)
        .into_iter()
        .filter(|item| item != "state/state-move.json")
        .collect();
    if !remaining.is_empty() {
        return Err(StoreError::Corrupt(format!(
            "local state files remained after verified cleanup: {}; reservation kept active so shared hosts cannot start against partial local state",
            remaining.join(", ")
        )));
    }

    // 8. Persist the durable post-cutover fence (`state/state-moved.json`) BEFORE releasing the
    //    `@state` reservation and removing `state/state-move.json` so there is zero window where
    //    a `single`-mode host or embedded writer can re-create local state after cutover.
    write_cutover_marker(
        &layout.state_dir(),
        &StateCutoverMarker {
            move_id: marker.move_id.clone(),
            target: target_backend.to_owned(),
            schema: state_schema.as_str().to_owned(),
            target_system_id: target_sys_id,
            target_database: target_db,
            keyring_system_id: kr_sys_id,
            keyring_database: kr_db,
            migrated_keys,
            completed: true,
        },
    )?;
    key_admin.release_state_move_reservation(&marker.move_id)?;
    cleanup_fence.release();
    remove_file_if_exists(&layout.state_dir().join(STATE_MOVE_MARKER_REL))?;
    sync_dir(&layout.state_dir())?;

    Ok(json!({
        "backend": target_backend,
        "schema": state_schema.as_str(),
        "moveId": marker.move_id,
        "resumed": resumed,
        "verified": true,
        "deletedLocalState": true,
        "counts": counts,
        "digests": digests,
    }))
}

#[cfg(feature = "auth")]
fn freeze_local_sqlite_stores(
    layout: &Layout,
    timeout_ms: u64,
) -> Result<FrozenSqliteStores, StoreError> {
    let mut frozen = FrozenSqliteStores {
        nonces: None,
        limits: None,
        person: None,
        tasks: None,
        usage: None,
    };
    freeze_missing_local_sqlite_stores(&mut frozen, layout, timeout_ms)?;
    Ok(frozen)
}

#[cfg(feature = "auth")]
fn freeze_missing_local_sqlite_stores(
    frozen: &mut FrozenSqliteStores,
    layout: &Layout,
    timeout_ms: u64,
) -> Result<(), StoreError> {
    let state_dir = layout.state_dir();
    if frozen.nonces.is_none() {
        frozen.nonces = lock_layout_sqlite_store(&state_dir, &layout.nonces_store(), timeout_ms)?;
    }
    if frozen.limits.is_none() {
        frozen.limits = lock_layout_sqlite_store(&state_dir, &layout.limits_store(), timeout_ms)?;
    }
    if frozen.person.is_none() {
        frozen.person = lock_layout_sqlite_store(&state_dir, &layout.person_store(), timeout_ms)?;
    }
    if frozen.tasks.is_none() {
        frozen.tasks = lock_layout_sqlite_store(&state_dir, &layout.tasks_store(), timeout_ms)?;
    }
    if frozen.usage.is_none() {
        frozen.usage = lock_layout_sqlite_store(&state_dir, &layout.usage_store(), timeout_ms)?;
    }
    Ok(())
}

fn digest_local_keys(layout: &Layout) -> Result<(usize, String), StoreError> {
    let mut fingerprints: Vec<Value> = Vec::new();
    for name in HOST_KEY_NAMES {
        let path = layout.keys_dir().join(format!("{name}.key"));
        if !path.exists() {
            continue;
        }
        let raw = Zeroizing::new(
            read_key(&path).map_err(|err| StoreError::Corrupt(err.message().to_owned()))?,
        );
        fingerprints.push(json!({
            "name": name,
            "sha256": sha256_hex(&raw),
        }));
    }
    let count = fingerprints.len();
    Ok((count, digest_json(&Value::Array(fingerprints))))
}

fn copy_and_verify_keys(
    layout: &Layout,
    pg: &PgStateStores,
    move_id: &str,
    attempt_token: &str,
) -> Result<(usize, String, BTreeMap<String, String>), StoreError> {
    let already_sealed = pg.keys.is_move_sealed(move_id).map_err(map_state)?;
    let mut src_fingerprints: Vec<Value> = Vec::new();
    let mut imported_file_digests: BTreeMap<String, String> = BTreeMap::new();
    for name in HOST_KEY_NAMES {
        let path = layout.keys_dir().join(format!("{name}.key"));
        if !path.exists() {
            continue;
        }
        let raw = Zeroizing::new(
            read_key(&path).map_err(|err| StoreError::Corrupt(err.message().to_owned()))?,
        );
        if !already_sealed {
            pg.keys
                .import_key_for_move(name, &raw, move_id, attempt_token)
                .map_err(map_state)?;
        }
        let hex = sha256_hex(&raw);
        imported_file_digests.insert(format!("keys/{name}.key"), format!("sha256:{hex}"));
        src_fingerprints.push(json!({ "name": name, "sha256": hex }));
    }
    // Read back all 6 host key names on the destination so stale/missing keys cannot pass.
    let mut dst_fingerprints: Vec<Value> = Vec::new();
    for name in HOST_KEY_NAMES {
        if let Some(got) = pg.keys.read_key(name).map_err(map_state)? {
            let got = Zeroizing::new(got);
            dst_fingerprints.push(json!({ "name": name, "sha256": sha256_hex(&got) }));
        }
    }
    let src_digest = digest_json(&Value::Array(src_fingerprints.clone()));
    let dst_digest = digest_json(&Value::Array(dst_fingerprints.clone()));
    verify_equal(
        "keys",
        src_fingerprints.len(),
        dst_fingerprints.len(),
        &src_digest,
        &dst_digest,
    )?;
    Ok((src_fingerprints.len(), src_digest, imported_file_digests))
}

fn digest_local_journal_and_events(
    workspace: &Workspace,
    declared_spaces: &[String],
) -> Result<(String, String), StoreError> {
    let local_log = crate::journal::file_log(workspace.layout(), &workspace.config().journal, None);
    let spaces_sorted: Vec<String> = declared_spaces
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let expected_journal_entries =
        verify_local_journal_files_to_eof(workspace.layout(), &local_log)?;
    let expected_phys_events =
        verify_local_event_streams_to_eof(workspace.layout(), &local_log, &spaces_sorted)?;

    let mut j_hasher = StreamHasher::new("umbel-move-journal/1");
    local_log
        .read_journal(0, &mut |view| {
            let entry = crate::events::entry_of(view).map_err(|msg| StateError::Corrupt {
                store: "events",
                message: msg,
            })?;
            let val = serde_json::to_value(&entry).map_err(|e| StateError::Corrupt {
                store: "events",
                message: format!("serialize local journal entry {}: {e}", entry.seq),
            })?;
            j_hasher.push_value(&json!({ "seq": entry.seq, "entry": val }));
            Ok(())
        })
        .map_err(map_state)?;
    let (j_count, j_digest) = j_hasher.finish();
    if j_count != expected_journal_entries {
        return Err(StoreError::Corrupt(format!(
            "local journal scan hashed {j_count} entries vs {expected_journal_entries} verified physical entries"
        )));
    }

    let mut e_hasher = StreamHasher::new("umbel-move-events/1");
    for space in &spaces_sorted {
        let tail = local_log.tail(space).map_err(map_state)?;
        if tail.seq == 0 {
            continue;
        }
        let mut cursor = 0u64;
        while cursor < tail.seq {
            let views = local_log
                .read_events(space, cursor, 1_000, tail.seq)
                .map_err(map_state)?;
            if views.is_empty() {
                break;
            }
            for view in views {
                let ev = crate::events::event_of(view).map_err(|msg| {
                    StoreError::Corrupt(format!("local event view downcast failed: {msg}"))
                })?;
                if ev.space.as_str() != space.as_str() {
                    return Err(StoreError::Corrupt(format!(
                        "local event stream `{space}` seq {} has mismatched body space `{}`",
                        ev.seq, ev.space
                    )));
                }
                cursor = ev.seq;
                let val = serde_json::to_value(&ev).map_err(|e| {
                    StoreError::Corrupt(format!("serialize local event {space}#{}: {e}", ev.seq))
                })?;
                e_hasher.push_value(&json!({ "space": space, "seq": ev.seq, "event": val }));
            }
        }
    }
    let (e_count, e_digest) = e_hasher.finish();
    if e_count != expected_phys_events {
        return Err(StoreError::Corrupt(format!(
            "local event stream scan hashed {e_count} events vs {expected_phys_events} physical lines to EOF"
        )));
    }
    Ok((j_digest, e_digest))
}

fn copy_and_verify_journal_and_events(
    workspace: &Workspace,
    declared_spaces: &[String],
    pg: &PgStateStores,
) -> Result<(usize, String, usize, String), StoreError> {
    let local_log = crate::journal::file_log(workspace.layout(), &workspace.config().journal, None);
    let spaces_sorted: Vec<String> = declared_spaces
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    // Validate physical journal segments/active file AND event streams BEFORE catch-up opens any
    // stream writer so an unterminated trailing event can never be truncated before EOF check.
    let expected_journal_entries =
        verify_local_journal_files_to_eof(workspace.layout(), &local_log)?;
    verify_local_event_streams_before_catchup(workspace.layout(), &local_log, &spaces_sorted)?;
    // Catch up any pending local projection before copying so event streams match the journal
    // (using the move-aware entry point since `state/state-move.json` is already durable).
    local_log
        .catch_up_pending_for_state_move(&spaces_sorted)
        .map_err(map_state)?;
    // Validate every local event stream through physical EOF AFTER catch-up and BEFORE copying.
    let expected_phys_events =
        verify_local_event_streams_to_eof(workspace.layout(), &local_log, &spaces_sorted)?;

    // Copy journal entries with streaming O(1)-memory SHA-256 verification.
    let mut src_j_hasher = StreamHasher::new("umbel-move-journal/1");
    local_log
        .read_journal(0, &mut |view| {
            let entry = crate::events::entry_of(view).map_err(|msg| StateError::Corrupt {
                store: "events",
                message: msg,
            })?;
            let line = serde_json::to_string(&entry).map_err(|e| StateError::Failed {
                store: "events",
                message: e.to_string(),
            })?;
            pg.events.import_journal_entry(entry.seq, &line)?;
            let val = serde_json::to_value(&entry).map_err(|e| StateError::Corrupt {
                store: "events",
                message: format!("serialize local journal entry {}: {e}", entry.seq),
            })?;
            src_j_hasher.push_value(&json!({ "seq": entry.seq, "entry": val }));
            Ok(())
        })
        .map_err(map_state)?;
    let (src_j_count, src_j_digest) = src_j_hasher.finish();
    if src_j_count != expected_journal_entries {
        return Err(StoreError::Corrupt(format!(
            "copied {src_j_count} journal entries vs {expected_journal_entries} verified physical entries"
        )));
    }

    let mut dst_j_hasher = StreamHasher::new("umbel-move-journal/1");
    let mut first_retained_jseq: Option<u64> = None;
    pg.events
        .read_journal(0, &mut |view| {
            let entry = crate::events::entry_of(view).map_err(|msg| StateError::Corrupt {
                store: "events",
                message: msg,
            })?;
            first_retained_jseq.get_or_insert(entry.seq);
            let val = serde_json::to_value(&entry).map_err(|e| StateError::Corrupt {
                store: "events",
                message: format!("serialize pg journal entry {}: {e}", entry.seq),
            })?;
            dst_j_hasher.push_value(&json!({ "seq": entry.seq, "entry": val }));
            Ok(())
        })
        .map_err(map_state)?;
    let (dst_j_count, dst_j_digest) = dst_j_hasher.finish();
    verify_equal(
        "journal",
        src_j_count,
        dst_j_count,
        &src_j_digest,
        &dst_j_digest,
    )?;

    // Copy events per declared space, then scan physical `<state>.events` independently of
    // `event_heads` (requiring `event_heads` to agree with physical rows so orphaned events
    // without a head or past a head can never be certified), and verify the complete destination
    // event set across all destination spaces (including zero-tail source spaces).
    let mut src_e_hasher = StreamHasher::new("umbel-move-events/1");
    for space in &spaces_sorted {
        let tail = local_log.tail(space).map_err(map_state)?;
        let mut cursor = 0u64;
        while cursor < tail.seq {
            let views = local_log
                .read_events(space, cursor, 1_000, tail.seq)
                .map_err(map_state)?;
            if views.is_empty() {
                break;
            }
            for view in views {
                let ev = crate::events::event_of(view).map_err(|msg| {
                    StoreError::Corrupt(format!("local event view downcast failed: {msg}"))
                })?;
                if ev.space.as_str() != space.as_str() {
                    return Err(StoreError::Corrupt(format!(
                        "local event stream `{space}` seq {} has mismatched body space `{}`",
                        ev.seq, ev.space
                    )));
                }
                cursor = ev.seq;
                let at_ms = chrono::DateTime::parse_from_rfc3339(&ev.timestamp)
                    .map(|dt| dt.timestamp_millis())
                    .map_err(|e| {
                        StoreError::Corrupt(format!(
                            "local event {space}#{} has invalid RFC 3339 timestamp `{}`: {e}",
                            ev.seq, ev.timestamp
                        ))
                    })?;
                let line = ev.to_line();
                pg.events
                    .import_event(space, &line, ev.trace_id.as_deref(), at_ms)
                    .map_err(map_state)?;
                let val = serde_json::to_value(&ev).map_err(|e| {
                    StoreError::Corrupt(format!("serialize local event {space}#{}: {e}", ev.seq))
                })?;
                src_e_hasher.push_value(&json!({ "space": space, "seq": ev.seq, "event": val }));
            }
        }
    }

    let (dst_spaces, dst_phys_rows) = pg
        .events
        .snapshot_spaces_and_verify_heads()
        .map_err(map_state)?;
    let mut dst_e_hasher = StreamHasher::new("umbel-move-events/1");
    for space in &dst_spaces {
        let dst_tail = pg.events.tail(space).map_err(map_state)?;
        let mut d_cursor = 0u64;
        while d_cursor < dst_tail.seq {
            let views = pg
                .events
                .read_events(space, d_cursor, 1_000, dst_tail.seq)
                .map_err(map_state)?;
            if views.is_empty() {
                break;
            }
            for view in views {
                let ev = crate::events::event_of(view).map_err(|msg| {
                    StoreError::Corrupt(format!("pg event view downcast failed: {msg}"))
                })?;
                if ev.space.as_str() != space.as_str() {
                    return Err(StoreError::Corrupt(format!(
                        "pg event stream `{space}` seq {} has mismatched body space `{}`",
                        ev.seq, ev.space
                    )));
                }
                d_cursor = ev.seq;
                let val = serde_json::to_value(&ev).map_err(|e| {
                    StoreError::Corrupt(format!("serialize pg event {space}#{}: {e}", ev.seq))
                })?;
                dst_e_hasher.push_value(&json!({ "space": space, "seq": ev.seq, "event": val }));
            }
        }
    }

    let (src_e_count, src_e_digest) = src_e_hasher.finish();
    let (dst_e_count, dst_e_digest) = dst_e_hasher.finish();
    if src_e_count != expected_phys_events {
        return Err(StoreError::Corrupt(format!(
            "store-move --state source event scan copied {src_e_count} events vs {expected_phys_events} physical lines to EOF; local state was NOT deleted"
        )));
    }
    if dst_e_count != dst_phys_rows {
        return Err(StoreError::Corrupt(format!(
            "store-move --state destination event scan read {dst_e_count} rows vs {dst_phys_rows} physical rows in @state.events; local state was NOT deleted"
        )));
    }
    verify_equal(
        "events",
        src_e_count,
        dst_e_count,
        &src_e_digest,
        &dst_e_digest,
    )?;
    // Apply shared doctor's bidirectional journal <-> event correspondence check (preserving
    // pre-retention events older than the retained journal) BEFORE committing the receipt so
    // `store-move --state` can never certify an event stream that shared doctor rejects (Astra B4).
    let consistency = pg
        .events
        .verify_consistency_snapshot(Some(&spaces_sorted), |view| {
            crate::events::entry_of(view).map(|_| ())
        })
        .map_err(map_state)?;
    if let Some(err) = consistency.journal_error.or(consistency.events_error) {
        return Err(StoreError::Corrupt(format!(
            "store-move --state destination journal/event bidirectional consistency check failed: {err}; local state was NOT deleted"
        )));
    }
    verify_retained_events_match_journal_projection(pg, &spaces_sorted, first_retained_jseq)?;

    Ok((src_j_count, src_j_digest, src_e_count, src_e_digest))
}

#[cfg(feature = "auth")]
struct SqliteMoveSummary {
    nonces_count: usize,
    nonces_digest: String,
    limit_hits_count: usize,
    limit_bytes_count: usize,
    limits_digest: String,
    decisions_count: usize,
    logins_count: usize,
    person_digest: String,
    tasks_count: usize,
    tasks_digest: String,
    usage_records_count: usize,
    usage_drops_count: usize,
    usage_digest: String,
    usage_drops_digest: String,
    usage_high_water_seq: i64,
}

#[cfg(feature = "auth")]
fn copy_and_verify_sqlite_stores(
    pg: &PgStateStores,
    frozen: &FrozenSqliteStores,
) -> Result<SqliteMoveSummary, StoreError> {
    // 1. Nonces (exported directly from the frozen `BEGIN IMMEDIATE` handle).
    let src_nonces = match &frozen.nonces {
        Some(f) => f.export_nonces().map_err(map_state)?,
        None => Vec::new(),
    };
    for (key, at_ms, expires_ms) in &src_nonces {
        pg.nonces
            .import_row(key, *at_ms, *expires_ms)
            .map_err(map_state)?;
    }
    let dst_nonces = pg.nonces.snapshot_rows().map_err(map_state)?;
    let src_n_digest = digest_json(&json!(src_nonces));
    let dst_n_digest = digest_json(&json!(dst_nonces));
    verify_equal(
        "nonces",
        src_nonces.len(),
        dst_nonces.len(),
        &src_n_digest,
        &dst_n_digest,
    )?;

    // 2. Limits (atomic replace-all so resume never duplicates sliding-window samples).
    let (src_hits, src_bytes) = match &frozen.limits {
        Some(f) => f.export_limits().map_err(map_state)?,
        None => (Vec::new(), Vec::new()),
    };
    pg.limits
        .replace_all_for_import(&src_hits, &src_bytes)
        .map_err(map_state)?;
    let (dst_hits, dst_bytes) = pg.limits.snapshot_rows().map_err(map_state)?;
    let src_l_digest = digest_json(&json!({ "hits": src_hits, "bytes": src_bytes }));
    let dst_l_digest = digest_json(&json!({ "hits": dst_hits, "bytes": dst_bytes }));
    verify_equal(
        "limits",
        src_hits.len() + src_bytes.len(),
        dst_hits.len() + dst_bytes.len(),
        &src_l_digest,
        &dst_l_digest,
    )?;

    // 3. Person (decisions + logins) — verify complete destination set sorted by id.
    let (mut src_decisions, src_logins_raw) = match &frozen.person {
        Some(f) => f.export_person().map_err(map_state)?,
        None => (Vec::new(), Vec::new()),
    };
    src_decisions.sort_by(|a, b| a.id.cmp(&b.id));
    let mut src_logins: Vec<StoredLoginRecord> =
        src_logins_raw.into_iter().map(to_stored_login).collect();
    src_logins.sort_by(|a, b| a.id.cmp(&b.id));
    for d in &src_decisions {
        pg.person.import_decision(d).map_err(map_state)?;
    }
    for l in &src_logins {
        pg.person.import_login(l).map_err(map_state)?;
    }
    let (dst_decisions, dst_logins) = pg.person.snapshot_all().map_err(map_state)?;
    let src_p_digest = digest_json(&json!({
        "decisions": src_decisions.iter().map(decision_digest_value).collect::<Vec<_>>(),
        "logins": src_logins,
    }));
    let dst_p_digest = digest_json(&json!({
        "decisions": dst_decisions.iter().map(decision_digest_value).collect::<Vec<_>>(),
        "logins": dst_logins,
    }));
    verify_equal(
        "person",
        src_decisions.len() + src_logins.len(),
        dst_decisions.len() + dst_logins.len(),
        &src_p_digest,
        &dst_p_digest,
    )?;

    // 4. Tasks — verify complete destination set sorted by id.
    let mut src_tasks: Vec<TaskRecord> = match &frozen.tasks {
        Some(f) => f.export_tasks().map_err(map_state)?,
        None => Vec::new(),
    };
    src_tasks.sort_by(|a, b| a.id.cmp(&b.id));
    for t in &src_tasks {
        pg.tasks.import_task(t).map_err(map_state)?;
    }
    let dst_tasks = pg.tasks.snapshot_all().map_err(map_state)?;
    let src_t_digest = digest_json(&Value::Array(
        src_tasks.iter().map(task_digest_value).collect(),
    ));
    let dst_t_digest = digest_json(&Value::Array(
        dst_tasks.iter().map(task_digest_value).collect(),
    ));
    verify_equal(
        "tasks",
        src_tasks.len(),
        dst_tasks.len(),
        &src_t_digest,
        &dst_t_digest,
    )?;

    // 5. Usage: preserve original `seq` positions so previously issued `usage-list` cursors stay
    //    valid, advance the PostgreSQL identity sequence, and verify both records and ordered
    //    `(minute_ms, count)` drop buckets by count and canonical SHA-256 digest.
    let (src_usage_records, src_usage_drops, src_usage_hwm) = match &frozen.usage {
        Some(f) => {
            let (recs, drops) = f.export_usage().map_err(map_state)?;
            let hwm = f.export_usage_high_water_seq().map_err(map_state)?;
            (recs, drops, hwm)
        }
        None => (Vec::new(), Vec::new(), 0),
    };
    for (seq, rec) in &src_usage_records {
        pg.usage
            .import_record_with_seq(*seq, rec)
            .map_err(map_state)?;
    }
    pg.usage
        .sync_seq_after_import((src_usage_hwm > 0).then_some(src_usage_hwm))
        .map_err(map_state)?;
    let dst_usage_hwm = pg.usage.sequence_high_water().map_err(map_state)?;
    if dst_usage_hwm < src_usage_hwm {
        return Err(StoreError::Corrupt(format!(
            "store-move --state usage sequence high-water mismatch: source {src_usage_hwm} vs destination {dst_usage_hwm}; local state was NOT deleted"
        )));
    }
    for (minute_ms, count) in &src_usage_drops {
        pg.usage
            .import_drop_bucket(*minute_ms, *count)
            .map_err(map_state)?;
    }
    let dst_usage_records = pg.usage.snapshot_records().map_err(map_state)?;
    let src_u_digest = digest_json(&json!(src_usage_records));
    let dst_u_digest = digest_json(&json!(dst_usage_records));
    verify_equal(
        "usage",
        src_usage_records.len(),
        dst_usage_records.len(),
        &src_u_digest,
        &dst_u_digest,
    )?;

    let dst_usage_drops = pg.usage.snapshot_drop_buckets().map_err(map_state)?;
    let src_ud_digest = digest_json(&json!(src_usage_drops));
    let dst_ud_digest = digest_json(&json!(dst_usage_drops));
    verify_equal(
        "usage_drops",
        src_usage_drops.len(),
        dst_usage_drops.len(),
        &src_ud_digest,
        &dst_ud_digest,
    )?;

    Ok(SqliteMoveSummary {
        nonces_count: src_nonces.len(),
        nonces_digest: src_n_digest,
        limit_hits_count: src_hits.len(),
        limit_bytes_count: src_bytes.len(),
        limits_digest: src_l_digest,
        decisions_count: src_decisions.len(),
        logins_count: src_logins.len(),
        person_digest: src_p_digest,
        tasks_count: src_tasks.len(),
        tasks_digest: src_t_digest,
        usage_records_count: dst_usage_records.len(),
        usage_drops_count: dst_usage_drops.len(),
        usage_digest: src_u_digest,
        usage_drops_digest: src_ud_digest,
        usage_high_water_seq: src_usage_hwm,
    })
}

/// Re-digest every local store right before deleting local files to guarantee no concurrent
/// single-mode writer modified any store after its export (for example, by creating a previously
/// absent SQLite database file).
#[allow(clippy::too_many_arguments)]
fn verify_local_state_unchanged(
    workspace: &Workspace,
    declared_spaces: &[String],
    keys_digest: &str,
    journal_digest: &str,
    events_digest: &str,
    cursors_digest: &str,
    #[cfg(feature = "auth")] frozen: &FrozenSqliteStores,
    #[cfg(feature = "auth")] sqlite: &SqliteMoveSummary,
) -> Result<(), StoreError> {
    let layout = workspace.layout();
    let (_, cur_keys_digest) = digest_local_keys(layout)?;
    if cur_keys_digest != keys_digest {
        return Err(StoreError::Busy);
    }
    let (cur_j_digest, cur_e_digest) = digest_local_journal_and_events(workspace, declared_spaces)?;
    if cur_j_digest != journal_digest || cur_e_digest != events_digest {
        return Err(StoreError::Busy);
    }
    let cur_cursors: Vec<Value> = read_local_cursors(layout, declared_spaces)?
        .into_iter()
        .map(|(space, key, record)| json!({ "space": space, "key": key, "record": record }))
        .collect();
    if digest_json(&Value::Array(cur_cursors)) != cursors_digest {
        return Err(StoreError::Busy);
    }
    #[cfg(feature = "auth")]
    {
        frozen.verify_identities_and_absences(layout)?;
        let cur_nonces = match &frozen.nonces {
            Some(f) => f.export_nonces().map_err(map_state)?,
            None => Vec::new(),
        };
        if digest_json(&json!(cur_nonces)) != sqlite.nonces_digest {
            return Err(StoreError::Busy);
        }
        let (cur_hits, cur_bytes) = match &frozen.limits {
            Some(f) => f.export_limits().map_err(map_state)?,
            None => (Vec::new(), Vec::new()),
        };
        if digest_json(&json!({ "hits": cur_hits, "bytes": cur_bytes })) != sqlite.limits_digest {
            return Err(StoreError::Busy);
        }
        let (mut cur_decisions, cur_logins_raw) = match &frozen.person {
            Some(f) => f.export_person().map_err(map_state)?,
            None => (Vec::new(), Vec::new()),
        };
        cur_decisions.sort_by(|a, b| a.id.cmp(&b.id));
        let mut cur_logins: Vec<StoredLoginRecord> =
            cur_logins_raw.into_iter().map(to_stored_login).collect();
        cur_logins.sort_by(|a, b| a.id.cmp(&b.id));
        let cur_p_digest = digest_json(&json!({
            "decisions": cur_decisions.iter().map(decision_digest_value).collect::<Vec<_>>(),
            "logins": cur_logins,
        }));
        if cur_p_digest != sqlite.person_digest {
            return Err(StoreError::Busy);
        }
        let mut cur_tasks = match &frozen.tasks {
            Some(f) => f.export_tasks().map_err(map_state)?,
            None => Vec::new(),
        };
        cur_tasks.sort_by(|a, b| a.id.cmp(&b.id));
        let cur_t_digest = digest_json(&Value::Array(
            cur_tasks.iter().map(task_digest_value).collect(),
        ));
        if cur_t_digest != sqlite.tasks_digest {
            return Err(StoreError::Busy);
        }
        let (cur_usage, cur_drops, cur_hwm) = match &frozen.usage {
            Some(f) => {
                let (u, d) = f.export_usage().map_err(map_state)?;
                let hwm = f.export_usage_high_water_seq().map_err(map_state)?;
                (u, d, hwm)
            }
            None => (Vec::new(), Vec::new(), 0),
        };
        if digest_json(&json!(cur_usage)) != sqlite.usage_digest
            || digest_json(&json!(cur_drops)) != sqlite.usage_drops_digest
            || cur_hwm != sqlite.usage_high_water_seq
        {
            return Err(StoreError::Busy);
        }
    }
    Ok(())
}

#[cfg(feature = "auth")]
fn verify_surviving_sqlite_stores(
    layout: &Layout,
    frozen: &FrozenSqliteStores,
    digests: &Value,
) -> Result<(), StoreError> {
    frozen.verify_identities_and_absences(layout)?;
    let check_digest = |field: &str, got: &str| -> Result<(), StoreError> {
        let Some(want) = digests.get(field).and_then(Value::as_str) else {
            return Err(StoreError::Corrupt(format!(
                "cleanup receipt is missing expected `{field}` digest"
            )));
        };
        if got != want {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "surviving local SQLite store `{field}` changed after verification ({got} != {want}); refusing to delete modified local state"
                )),
            });
        }
        Ok(())
    };
    if let Some(f) = &frozen.nonces {
        let cur = f.export_nonces().map_err(map_state)?;
        check_digest("nonces", &digest_json(&json!(cur)))?;
    }
    if let Some(f) = &frozen.limits {
        let (cur_hits, cur_bytes) = f.export_limits().map_err(map_state)?;
        check_digest(
            "limits",
            &digest_json(&json!({ "hits": cur_hits, "bytes": cur_bytes })),
        )?;
    }
    if let Some(f) = &frozen.person {
        let (mut cur_d, cur_l_raw) = f.export_person().map_err(map_state)?;
        cur_d.sort_by(|a, b| a.id.cmp(&b.id));
        let mut cur_l: Vec<StoredLoginRecord> =
            cur_l_raw.into_iter().map(to_stored_login).collect();
        cur_l.sort_by(|a, b| a.id.cmp(&b.id));
        let digest = digest_json(&json!({
            "decisions": cur_d.iter().map(decision_digest_value).collect::<Vec<_>>(),
            "logins": cur_l,
        }));
        check_digest("person", &digest)?;
    }
    if let Some(f) = &frozen.tasks {
        let mut cur = f.export_tasks().map_err(map_state)?;
        cur.sort_by(|a, b| a.id.cmp(&b.id));
        let digest = digest_json(&Value::Array(cur.iter().map(task_digest_value).collect()));
        check_digest("tasks", &digest)?;
    }
    if let Some(f) = &frozen.usage {
        let (cur_u, cur_d) = f.export_usage().map_err(map_state)?;
        check_digest("usage", &digest_json(&json!(cur_u)))?;
        check_digest("usageDrops", &digest_json(&json!(cur_d)))?;
        let cur_hwm = f.export_usage_high_water_seq().map_err(map_state)?;
        let Some(want_hwm) = digests.get("usageHighWaterSeq").and_then(Value::as_i64) else {
            return Err(StoreError::Corrupt(
                "cleanup receipt is missing expected `usageHighWaterSeq`".to_owned(),
            ));
        };
        if cur_hwm != want_hwm {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "surviving local usage store high-water sequence changed after verification ({cur_hwm} != {want_hwm}); refusing to delete modified local state"
                )),
            });
        }
    }
    Ok(())
}
