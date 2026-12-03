//! File-keyring operational helpers: host-key rotation, scoped pending-destruction recovery,
//! anchored directory/file I/O, and state persistence for [`FilesKeyring`].

use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::keyring::ResumeDestructionsError;
use crate::keyring::files::{
    DirHandle, FilesKeyring, FilesKeyringState, KeyWithId, MAX_KEY_FILE_BYTES,
    MAX_STATE_JSON_BYTES, STATE_FILE, StoredEpochLifecycle, epoch_filename, epoch_map_key,
    wipe_and_unlink_epoch_file, wipe_and_unlink_file_in_dir,
};
use crate::seal::{KEY_BYTES, encode_hex};

/// Error returned if [`FilesKeyring::rotate_host_keys_detailed`] fails partway through replacing
/// `host:*` long-lived key files or saving the bumped `state.json` generation.
#[derive(Debug)]
pub struct FilesHostRotateError {
    /// Every `host:*` key name whose replacement file was already atomically published on disk.
    pub rotated: Vec<String>,
    /// True iff `state.json` was already mutated on disk (for example, the pre-publish durable
    /// backup-verification invalidation and generation bump committed before a later failure).
    pub state_mutated: bool,
    /// Whether the final `state.json` generation and pending-rotation state were durably persisted
    /// (`true` when no key changed on disk or when `save_state` succeeded).
    pub generation_saved: bool,
    /// Underlying error that stopped host-key rotation.
    pub error: StoreError,
}

/// Finish pending `Destroying` epoch files in a `files` keyring under `keyring.lock` (scoped to
/// `(backend_id, schema_name)` when `scope` is `Some`), returning every completed `(backend_id,
/// schema_name, epoch)` identity and preserving partial progress (plus the failed epoch identity)
/// on error.
pub(super) fn resume_files_pending_destructions_detailed(
    keyring: &FilesKeyring,
    scope: Option<(&str, &str)>,
) -> Result<Vec<(String, String, u64)>, ResumeDestructionsError> {
    let pre_err = |error| ResumeDestructionsError {
        completed_epochs: Vec::new(),
        failed_epoch: None,
        commit_unknown: false,
        error,
    };
    umbel_store::blocking::check().map_err(pre_err)?;
    let mut completed = Vec::new();
    let mut failed_epoch = None;
    let res = keyring.with_locked_root(|_, root_dir| {
        let (mut state, prev_len) = load_state_with_len(root_dir)?;
        let mut pending: Vec<(String, String, String, u64)> = state
            .epochs
            .iter()
            .filter(|(_, rec)| {
                rec.state == StoredEpochLifecycle::Destroying
                    && scope.is_none_or(|(b, s)| rec.backend_id == b && rec.schema_name == s)
            })
            .map(|(k, rec)| {
                (
                    k.clone(),
                    rec.backend_id.clone(),
                    rec.schema_name.clone(),
                    rec.epoch,
                )
            })
            .collect();
        if pending.is_empty() {
            return Ok(());
        }
        pending.sort_by(|a, b| (&a.1, &a.2, a.3).cmp(&(&b.1, &b.2, b.3)));
        for (map_key, backend_id, schema_name, epoch) in pending {
            if let Err(err) = wipe_and_unlink_epoch_file(root_dir, &backend_id, &schema_name, epoch)
            {
                failed_epoch = Some((backend_id, schema_name, epoch));
                if !completed.is_empty() {
                    let _ = save_state_for_cleanup(root_dir, &state, prev_len, false);
                }
                return Err(err);
            }
            state.epochs.remove(&map_key);
            completed.push((backend_id, schema_name, epoch));
        }
        save_state_for_cleanup(root_dir, &state, prev_len, false)
    });
    match res {
        Ok(()) => Ok(completed),
        Err(error) => Err(ResumeDestructionsError {
            completed_epochs: completed,
            failed_epoch,
            commit_unknown: false,
            error,
        }),
    }
}

/// Purge any crashed `PendingCreate` epoch key files and metadata for `(backend_id, schema_name)`
/// during space retirement under `keyring.lock`.
pub(super) fn purge_files_pending_creates(
    keyring: &FilesKeyring,
    backend_id: &str,
    schema_name: &str,
) -> Result<usize, StoreError> {
    umbel_store::blocking::check()?;
    keyring.with_locked_root(|_, root_dir| {
        let (mut state, prev_len) = load_state_with_len(root_dir)?;
        let mut pending: Vec<(String, u64)> = state
            .epochs
            .iter()
            .filter(|(_, rec)| {
                rec.state == StoredEpochLifecycle::PendingCreate
                    && rec.backend_id == backend_id
                    && rec.schema_name == schema_name
            })
            .map(|(k, rec)| (k.clone(), rec.epoch))
            .collect();
        if pending.is_empty() {
            return Ok(0);
        }
        pending.sort_by_key(|(_, ep)| *ep);
        let mut purged = 0usize;
        for (map_key, epoch) in pending {
            wipe_and_unlink_epoch_file(root_dir, backend_id, schema_name, epoch)?;
            state.epochs.remove(&map_key);
            purged += 1;
        }
        state.generation = state.generation.saturating_add(1);
        save_state_for_cleanup(root_dir, &state, prev_len, false)?;
        Ok(purged)
    })
}

/// Rotate every `host:*` long-lived key file inside a `files` keyring.
///
/// Under `keyring.lock`, this durably invalidates `last_verified_at_ms`, advances `generation`,
/// and marks `pending_host_rotation = true` in `state.json` BEFORE publishing the first
/// replacement key file so a crash mid-rotation can never leave an obsolete backup marked verified
/// or allow pre-rotation backup snapshots to stamp themselves current. After replacing every
/// `host:*` key (or after a partial replacement error), it advances `generation` again and clears
/// `pending_host_rotation` so any lock-free reader reloads the committed replacements.
pub(super) fn rotate_files_host_keys_detailed(
    keyring: &FilesKeyring,
) -> Result<Vec<String>, FilesHostRotateError> {
    let mut rotated = Vec::new();
    let mut state_mutated = false;
    let mut generation_saved = true;
    let res = keyring.with_locked_root(|_, root_dir| {
        let (mut state, prev_len) = load_state_with_len(root_dir)?;
        let Some(dir) = open_long_lived_dir(root_dir, false)? else {
            if state.pending_host_rotation {
                state.generation = state.generation.saturating_add(1);
                state.pending_host_rotation = false;
                state.last_verified_at_ms = None;
                if let Err((published, err)) =
                    save_state_for_cleanup_detailed(root_dir, &state, prev_len, true)
                {
                    if published {
                        state_mutated = true;
                        generation_saved = false;
                    }
                    return Err(err);
                }
                state_mutated = true;
            }
            return Ok(());
        };
        let mut targets: Vec<(String, String)> = Vec::new();
        let mut stale_host_temps: Vec<String> = Vec::new();
        for fname in read_dir_names(&dir)? {
            if let Some(rest) = fname.strip_prefix('.') {
                if let Some((leaf, _suffix)) = rest.split_once(".tmp-")
                    && decode_long_lived_filename(leaf).is_some_and(|n| n.starts_with("host:"))
                {
                    stale_host_temps.push(fname);
                }
                continue;
            }
            let Some(name) = decode_long_lived_filename(&fname) else {
                continue;
            };
            if name.starts_with("host:") {
                targets.push((name, fname));
            }
        }
        targets.sort_by(|a, b| a.0.cmp(&b.0));
        stale_host_temps.sort();

        if targets.is_empty() {
            for tmp in &stale_host_temps {
                wipe_and_unlink_file_in_dir(&dir, tmp)?;
            }
            if !stale_host_temps.is_empty() {
                dir.sync_dir()?;
            }
            if state.pending_host_rotation {
                state.generation = state.generation.saturating_add(1);
                state.pending_host_rotation = false;
                state.last_verified_at_ms = None;
                if let Err((published, err)) =
                    save_state_for_cleanup_detailed(root_dir, &state, prev_len, true)
                {
                    if published {
                        state_mutated = true;
                        generation_saved = false;
                    }
                    return Err(err);
                }
                state_mutated = true;
            }
            return Ok(());
        }

        // Validate every existing logical `host:*` key (including extended `:len` + `:pN` chunks)
        // and plan logical-unit replacements BEFORE mutating `state.json` or any key file.
        let mut raw_entries: std::collections::BTreeMap<String, Zeroizing<[u8; KEY_BYTES]>> =
            std::collections::BTreeMap::new();
        for (name, fname) in &targets {
            let (raw_vec, _) = dir.read_strict_file_with_id(fname, Some(64))?;
            let raw_bytes = Zeroizing::new(raw_vec);
            if raw_bytes.len() != KEY_BYTES {
                return Err(StoreError::Corrupt(format!(
                    "host keyring file `{name}` has invalid length {} (expected {KEY_BYTES})",
                    raw_bytes.len()
                )));
            }
            let mut arr = Zeroizing::new([0u8; KEY_BYTES]);
            arr.copy_from_slice(&raw_bytes);
            raw_entries.insert(name.clone(), arr);
        }
        let plans = crate::keyring::types::plan_logical_host_key_rotations_with_recovery(
            &raw_entries,
            None,
            state.pending_host_rotation,
        )?;

        // Phase 1: durably clear `last_verified_at_ms`, advance `generation`, and mark
        // `pending_host_rotation = true` BEFORE publishing any replacement key file.
        let had_prior_pending = state.pending_host_rotation;
        state.generation = state.generation.saturating_add(1);
        state.last_verified_at_ms = None;
        state.pending_host_rotation = true;
        if let Err((published, err)) =
            save_state_for_cleanup_detailed(root_dir, &state, prev_len, true)
        {
            if published {
                state_mutated = true;
                generation_saved = false;
            }
            return Err(err);
        }
        state_mutated = true;

        // Phase 2: atomically replace every logical `host:*` key (including `:len` + `:pN` chunks).
        for plan in plans {
            let mut any_part_published = false;
            for (slot_name, fresh) in plan.raw_updates {
                let fname = format!("{}.key", crate::seal::encode_hex(slot_name.as_bytes()));
                match dir.atomic_replace_0600_detailed(&fname, &*fresh) {
                    Ok(()) => any_part_published = true,
                    Err((published, err)) => {
                        if published || any_part_published {
                            rotated.push(plan.logical_name);
                        }
                        if !rotated.is_empty() {
                            state.generation = state.generation.saturating_add(1);
                        }
                        // Keep `pending_host_rotation = true` whenever any host key was already
                        // replaced so `record_backup_verified` continues refusing this partially
                        // rotated keyring until a clean re-run replaces every `host:*` target.
                        state.pending_host_rotation = had_prior_pending || !rotated.is_empty();
                        state.last_verified_at_ms = None;
                        generation_saved =
                            save_state_for_cleanup(root_dir, &state, prev_len, true).is_ok();
                        return Err(err);
                    }
                }
            }
            rotated.push(plan.logical_name);
        }

        // Phase 2b: now that every canonical `host:*` file has been atomically replaced with a
        // fresh inode, wipe and unlink any stale dot-prefixed temporary hard links left behind by
        // an earlier crash between `linkat` and `unlinkat`, so old plaintext host keys never
        // linger in `long_lived/`.
        if !stale_host_temps.is_empty() {
            for tmp in &stale_host_temps {
                if let Err(err) = wipe_and_unlink_file_in_dir(&dir, tmp) {
                    state.generation = state.generation.saturating_add(1);
                    state.pending_host_rotation = true;
                    state.last_verified_at_ms = None;
                    generation_saved =
                        save_state_for_cleanup(root_dir, &state, prev_len, true).is_ok();
                    return Err(err);
                }
            }
            if let Err(err) = dir.sync_dir() {
                state.generation = state.generation.saturating_add(1);
                state.pending_host_rotation = true;
                state.last_verified_at_ms = None;
                generation_saved = save_state_for_cleanup(root_dir, &state, prev_len, true).is_ok();
                return Err(err);
            }
        }

        // Phase 3: advance `generation` again and clear `pending_host_rotation` so any reader that
        // observed Phase 1's generation reloads the completed replacements.
        state.generation = state.generation.saturating_add(1);
        state.pending_host_rotation = false;
        state.last_verified_at_ms = None;
        if let Err(err) = save_state_for_cleanup(root_dir, &state, prev_len, true) {
            generation_saved = false;
            return Err(err);
        }
        Ok(())
    });
    match res {
        Ok(()) => Ok(rotated),
        Err(error) => Err(FilesHostRotateError {
            rotated,
            state_mutated,
            generation_saved,
            error,
        }),
    }
}

pub(super) fn load_state_with_id(
    root_dir: &DirHandle,
) -> Result<(FilesKeyringState, Option<(u64, u64)>), StoreError> {
    let (state, id, _len) = load_state_raw(root_dir)?;
    Ok((state, id))
}

pub(super) fn load_state_with_len(
    root_dir: &DirHandle,
) -> Result<(FilesKeyringState, u64), StoreError> {
    let (state, _id, len) = load_state_raw(root_dir)?;
    Ok((state, len))
}

type LoadedFilesState = (FilesKeyringState, Option<(u64, u64)>, u64);

fn load_state_raw(root_dir: &DirHandle) -> Result<LoadedFilesState, StoreError> {
    let (bytes, id) = root_dir.read_strict_file_with_id(STATE_FILE, None)?;
    let len = bytes.len() as u64;
    let state: FilesKeyringState = serde_json::from_slice(&bytes)
        .map_err(|_| StoreError::Corrupt("corrupt keyring state.json".to_owned()))?;
    if state.version != 1 {
        return Err(StoreError::SchemaMismatch {
            found: state.version,
            supported: 1,
        });
    }
    Ok((state, id, len))
}

pub(super) fn load_state(root_dir: &DirHandle) -> Result<FilesKeyringState, StoreError> {
    load_state_with_id(root_dir).map(|(state, _)| state)
}

pub(super) fn open_epoch_dir(
    root_dir: &DirHandle,
    backend_id: &str,
    schema_name: &str,
    create: bool,
) -> Result<Option<DirHandle>, StoreError> {
    validate_path_segment("backend_id", backend_id)?;
    validate_path_segment("schema_name", schema_name)?;
    let parts = ["epochs", backend_id, schema_name];
    root_dir.walk_dirs(&parts, create)
}

pub(super) fn open_long_lived_dir(
    root_dir: &DirHandle,
    create: bool,
) -> Result<Option<DirHandle>, StoreError> {
    root_dir.walk_dirs(&["long_lived"], create)
}

pub(super) fn read_key_in_dir(
    dir: &DirHandle,
    filename: &str,
) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
    read_key_in_dir_with_id(dir, filename).map(|(k, _)| k)
}

pub(super) fn read_key_in_dir_with_id(
    dir: &DirHandle,
    filename: &str,
) -> Result<KeyWithId, StoreError> {
    let (raw, file_id) = dir.read_strict_file_with_id(filename, Some(MAX_KEY_FILE_BYTES))?;
    let bytes = Zeroizing::new(raw);
    if bytes.len() != KEY_BYTES {
        return Err(StoreError::Corrupt(format!(
            "key file `{filename}` has length {} (expected {KEY_BYTES})",
            bytes.len()
        )));
    }
    let mut out = Zeroizing::new([0u8; KEY_BYTES]);
    out.copy_from_slice(&bytes);
    Ok((out, file_id))
}

/// Canonical runtime epoch lookup path used by [`FilesKeyring::load_epoch_key`].
pub(super) fn load_epoch_key_in_root(
    root_dir: &DirHandle,
    state: &FilesKeyringState,
    backend_id: &str,
    schema_name: &str,
    epoch: u64,
) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
    load_epoch_key_in_root_with_id(root_dir, state, backend_id, schema_name, epoch).map(|(k, _)| k)
}

pub(super) fn load_epoch_key_in_root_with_id(
    root_dir: &DirHandle,
    state: &FilesKeyringState,
    backend_id: &str,
    schema_name: &str,
    epoch: u64,
) -> Result<KeyWithId, StoreError> {
    let map_key = epoch_map_key(backend_id, schema_name, epoch);
    let Some(rec) = state.epochs.get(&map_key) else {
        return Err(StoreError::EpochMissing { epoch });
    };
    if rec.state.as_live().is_none() {
        return Err(StoreError::EpochMissing { epoch });
    }
    let Some(dir) = open_epoch_dir(root_dir, backend_id, schema_name, false)? else {
        return Err(StoreError::EpochMissing { epoch });
    };
    let filename = epoch_filename(epoch);
    if !dir.exists_no_follow(&filename)? {
        return Err(StoreError::EpochMissing { epoch });
    }
    read_key_in_dir_with_id(&dir, &filename)
}

pub(super) fn validate_path_segment(label: &str, value: &str) -> Result<(), StoreError> {
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(StoreError::invalid(format!(
            "invalid {label} `{value}` for file keyring"
        )));
    }
    Ok(())
}

/// Bijective filename encoding (`<lowercase-hex>.key`) for validated long-lived key names so no
/// two distinct names can ever alias onto the same file.
pub(super) fn long_lived_filename(name: &str) -> Result<String, StoreError> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':'))
    {
        return Err(StoreError::invalid(format!(
            "invalid long-lived key name `{name}`"
        )));
    }
    Ok(format!("{}.key", encode_hex(name.as_bytes())))
}

/// Fsync `root_dir`, `epochs`, `epochs/<backend_id>`, and `epochs/<backend_id>/<schema_name>` so
/// recovery after a crash between `mkdirat`/`linkat` and parent `fsync` guarantees durability of
/// every directory entry along the epoch path before advancing `state.json`.
pub(super) fn sync_epoch_ancestors(
    root_dir: &DirHandle,
    backend_id: &str,
    schema_name: &str,
) -> Result<(), StoreError> {
    validate_path_segment("backend_id", backend_id)?;
    validate_path_segment("schema_name", schema_name)?;
    root_dir.sync_dir()?;
    if let Some(d1) = root_dir.walk_dirs(&["epochs"], false)? {
        d1.sync_dir()?;
        if let Some(d2) = d1.walk_dirs(&[backend_id], false)? {
            d2.sync_dir()?;
            if let Some(d3) = d2.walk_dirs(&[schema_name], false)? {
                d3.sync_dir()?;
            }
        }
    }
    Ok(())
}

pub(super) fn save_state_detailed(
    root_dir: &DirHandle,
    state: &FilesKeyringState,
) -> Result<(), (bool, StoreError)> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|err| {
        (
            false,
            StoreError::Io(format!("cannot serialize keyring state: {err}")),
        )
    })?;
    if bytes.len() as u64 > MAX_STATE_JSON_BYTES {
        return Err((
            false,
            StoreError::TooLarge(format!(
                "keyring state.json would exceed the {MAX_STATE_JSON_BYTES}-byte limit ({} bytes)",
                bytes.len()
            )),
        ));
    }
    root_dir.atomic_replace_0600_detailed(STATE_FILE, &bytes)
}

pub(super) fn save_state(
    root_dir: &DirHandle,
    state: &FilesKeyringState,
) -> Result<(), StoreError> {
    save_state_detailed(root_dir, state).map_err(|(_, err)| err)
}

/// Save `state.json` during cleanup or non-allocating lifecycle transitions (`destroy_epoch_key`,
/// `resume_pending_destructions`, `purge_pending_creates`, `mark_epoch_current`,
/// `mark_epoch_retired_at`, `record_backup_verified`, `PendingCreate` promotion, existing v1
/// long-lived key backfill, and host-key rotation): allows shrinking a pre-existing oversized v1
/// file back down toward `MAX_STATE_JSON_BYTES`, and permits bounded metadata headroom
/// (`headroom_bytes`) on an existing v1 file without allowing new epoch growth.
pub(super) fn save_state_with_headroom_detailed(
    root_dir: &DirHandle,
    state: &FilesKeyringState,
    prev_len: u64,
    headroom_bytes: u64,
) -> Result<(), (bool, StoreError)> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|err| {
        (
            false,
            StoreError::Io(format!("cannot serialize keyring state: {err}")),
        )
    })?;
    let new_len = bytes.len() as u64;
    let allowed = new_len <= MAX_STATE_JSON_BYTES
        || (headroom_bytes > 0 && new_len <= prev_len.saturating_add(headroom_bytes))
        || (prev_len > MAX_STATE_JSON_BYTES && new_len < prev_len);
    if !allowed {
        return Err((
            false,
            StoreError::TooLarge(format!(
                "keyring state.json would exceed the {MAX_STATE_JSON_BYTES}-byte limit ({new_len} bytes)"
            )),
        ));
    }
    root_dir.atomic_replace_0600_detailed(STATE_FILE, &bytes)
}

pub(super) fn save_state_with_headroom(
    root_dir: &DirHandle,
    state: &FilesKeyringState,
    prev_len: u64,
    headroom_bytes: u64,
) -> Result<(), StoreError> {
    save_state_with_headroom_detailed(root_dir, state, prev_len, headroom_bytes)
        .map_err(|(_, err)| err)
}

pub(super) fn save_state_for_cleanup_detailed(
    root_dir: &DirHandle,
    state: &FilesKeyringState,
    prev_len: u64,
    allow_lifecycle_headroom: bool,
) -> Result<(), (bool, StoreError)> {
    save_state_with_headroom_detailed(
        root_dir,
        state,
        prev_len,
        if allow_lifecycle_headroom { 64 } else { 0 },
    )
}

pub(super) fn save_state_for_cleanup(
    root_dir: &DirHandle,
    state: &FilesKeyringState,
    prev_len: u64,
    allow_lifecycle_headroom: bool,
) -> Result<(), StoreError> {
    save_state_for_cleanup_detailed(root_dir, state, prev_len, allow_lifecycle_headroom)
        .map_err(|(_, err)| err)
}

pub(super) fn decode_long_lived_filename(filename: &str) -> Option<String> {
    let hex = filename.strip_suffix(".key")?;
    if hex.is_empty() || !hex.len().is_multiple_of(2) {
        return None;
    }
    let mut bytes = Vec::with_capacity(hex.len() / 2);
    for &[hi, lo] in hex.as_bytes().as_chunks::<2>().0 {
        let nibble = |b: u8| match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            _ => None,
        };
        bytes.push((nibble(hi)? << 4) | nibble(lo)?);
    }
    String::from_utf8(bytes).ok()
}

#[cfg(unix)]
pub(super) fn read_dir_names(dir: &DirHandle) -> Result<Vec<String>, StoreError> {
    let mut reader = rustix::fs::Dir::read_from(&dir.fd)
        .map_err(|e| StoreError::Io(format!("cannot read keyring directory: {e}")))?;
    let mut names = Vec::new();
    while let Some(entry) = reader.read() {
        let entry =
            entry.map_err(|e| StoreError::Io(format!("cannot read keyring dir entry: {e}")))?;
        let raw = entry.file_name().to_bytes();
        if raw == b"." || raw == b".." {
            continue;
        }
        let name = std::str::from_utf8(raw)
            .map_err(|_| StoreError::Corrupt("non-UTF-8 entry in keyring directory".to_owned()))?;
        names.push(name.to_owned());
    }
    Ok(names)
}

#[cfg(not(unix))]
pub(super) fn read_dir_names(dir: &DirHandle) -> Result<Vec<String>, StoreError> {
    let entries = std::fs::read_dir(&dir.path)
        .map_err(|_| StoreError::Io("cannot read keyring directory".to_owned()))?;
    let mut names = Vec::new();
    for entry in entries {
        let entry =
            entry.map_err(|_| StoreError::Io("cannot inspect keyring dir entry".to_owned()))?;
        let fname = entry.file_name();
        let name = fname.to_str().ok_or_else(|| {
            StoreError::Corrupt("non-UTF-8 entry in keyring directory".to_owned())
        })?;
        names.push(name.to_owned());
    }
    Ok(names)
}

/// Allocate the next forced period id (`>= FORCED_PERIOD_BASE`) strictly above any existing forced
/// period recorded for `backend_id` in `state`.
pub(super) fn next_forced_period_id(
    state: &FilesKeyringState,
    backend_id: &str,
) -> Result<u64, StoreError> {
    let max_forced = state
        .epochs
        .values()
        .filter(|e| e.backend_id == backend_id && e.period_id >= crate::keyring::FORCED_PERIOD_BASE)
        .map(|e| e.period_id)
        .max();
    match max_forced {
        None => Ok(crate::keyring::FORCED_PERIOD_BASE),
        Some(max_f) => max_f
            .checked_add(1)
            .filter(|&next| i64::try_from(next).is_ok())
            .ok_or_else(|| StoreError::Corrupt("forced period_id overflow".to_owned())),
    }
}

pub(super) fn copy_files_epoch_keys(
    root_dir: &DirHandle,
    now: i64,
    backend_id: &str,
    src_schema: &str,
    dst_schema: &str,
    epochs: &[u64],
) -> Result<(), StoreError> {
    let mut state = load_state(root_dir)?;
    let Some(src_dir) = open_epoch_dir(root_dir, backend_id, src_schema, false)? else {
        return Err(StoreError::EpochMissing {
            epoch: epochs.first().copied().unwrap_or(1),
        });
    };
    // Stage all source reads and prospective inventory updates BEFORE writing any destination
    // key file so a `TooLarge` refusal can never leave untracked files on disk.
    let mut staged: Vec<(String, Zeroizing<[u8; KEY_BYTES]>)> = Vec::with_capacity(epochs.len());
    for &ep in epochs {
        let src_key = epoch_map_key(backend_id, src_schema, ep);
        let src_rec = state
            .epochs
            .get(&src_key)
            .cloned()
            .ok_or(StoreError::EpochMissing { epoch: ep })?;
        if src_rec.state.as_live().is_none() {
            return Err(StoreError::EpochMissing { epoch: ep });
        }
        let filename = epoch_filename(ep);
        if !src_dir.exists_no_follow(&filename)? {
            return Err(StoreError::EpochMissing { epoch: ep });
        }
        let raw = read_key_in_dir(&src_dir, &filename)?;
        staged.push((filename, raw));
        let dst_key = epoch_map_key(backend_id, dst_schema, ep);
        state.epochs.insert(
            dst_key,
            super::files::StoredEpochRecord {
                backend_id: backend_id.to_owned(),
                schema_name: dst_schema.to_owned(),
                epoch: ep,
                period_id: src_rec.period_id,
                state: src_rec.state,
                created_at: now,
                switched_at: src_rec.switched_at,
                retired_at: src_rec.retired_at,
            },
        );
    }
    state.generation = state.generation.saturating_add(1);
    let prospective_bytes = serde_json::to_vec_pretty(&state)
        .map_err(|err| StoreError::Io(format!("cannot serialize keyring state: {err}")))?;
    if prospective_bytes.len() as u64 > MAX_STATE_JSON_BYTES {
        return Err(StoreError::TooLarge(format!(
            "keyring state.json would exceed the {MAX_STATE_JSON_BYTES}-byte limit ({} bytes)",
            prospective_bytes.len()
        )));
    }
    let dst_dir = open_epoch_dir(root_dir, backend_id, dst_schema, true)?
        .ok_or_else(|| StoreError::Corrupt("failed to open destination epoch dir".to_owned()))?;
    for (filename, raw) in &staged {
        dst_dir.atomic_replace_0600(filename, &**raw)?;
    }
    root_dir.atomic_replace_0600(STATE_FILE, &prospective_bytes)
}
