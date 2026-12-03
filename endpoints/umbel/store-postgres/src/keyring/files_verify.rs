//! Read-only backup verification for `files` keyrings (`store-keyring-verify`, phase 6
//! specification, sections 4.7 and 7.2).
//!
//! Verifies every `state.epochs` map key and record through the exact runtime lookup path
//! (`load_epoch_key_in_root`), checks permissions and 32-byte key lengths without creating locks
//! or mutating the backup directory, and compares every live epoch key and long-lived key
//! material against the live `FilesKeyring` in constant time (`ct_eq_32`).

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use sha2::{Digest, Sha256};
use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::keyring::files::{DirHandle, FilesKeyring, epoch_filename, epoch_map_key};
use crate::keyring::files_ops::{
    decode_long_lived_filename, load_epoch_key_in_root_with_id, load_state_with_id,
    load_state_with_len, open_epoch_dir, open_long_lived_dir, read_dir_names, read_key_in_dir,
    read_key_in_dir_with_id, save_state_for_cleanup,
};
use crate::keyring::verify::{KeyringVerifyReport, ct_eq_32};
use crate::keyring::{
    ATTEST_KEY, EpochState, KeyringKind, NAMING_KEY, STATE_LOOKUP_KEY, VerifiedBackupSnapshot,
};
use crate::seal::KEY_BYTES;

/// Conditionally commit `last_verified_at_ms` under `keyring.lock` only if `state.generation`,
/// all live epochs, and all long-lived keys still match `snapshot`.
pub(super) fn record_files_backup_verified_if_current(
    keyring: &FilesKeyring,
    verified_at_ms: i64,
    snapshot: &VerifiedBackupSnapshot,
) -> Result<(), StoreError> {
    keyring.with_locked_root(|_, root_dir| {
        let (mut state, prev_len) = load_state_with_len(root_dir)?;
        if state.pending_host_rotation {
            return Err(StoreError::Conflict {
                current: Some(
                    "live files keyring has an interrupted host-key rotation; complete host-key rotation then take and verify a fresh keyring backup"
                        .to_owned(),
                ),
            });
        }
        if let Some(expected_gen) = snapshot.expected_generation
            && state.generation != expected_gen
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "live files keyring generation advanced to {} (backup verified at {}); take and verify a fresh keyring backup",
                    state.generation, expected_gen
                )),
            });
        }
        for rec in state.epochs.values() {
            if rec.state.as_live().is_none() {
                continue;
            }
            let identity = (rec.backend_id.clone(), rec.schema_name.clone(), rec.epoch);
            if !snapshot.verified_epochs.contains(&identity) {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "live files keyring now contains unverified epoch ({}, {}, {}); take and verify a fresh keyring backup",
                        rec.backend_id, rec.schema_name, rec.epoch
                    )),
                });
            }
            let Some(expected_digest) = snapshot.verified_epoch_digests.get(&identity) else {
                return Err(StoreError::Conflict {
                    current: Some(
                        "live files keyring epoch verification digest is missing; take and verify a fresh keyring backup"
                            .to_owned(),
                    ),
                });
            };
            let (live_bytes, _) = load_epoch_key_in_root_with_id(
                root_dir,
                &state,
                &rec.backend_id,
                &rec.schema_name,
                rec.epoch,
            )?;
            let live_digest = files_epoch_fingerprint(rec.period_id, &live_bytes);
            if !ct_eq_32(&live_digest, expected_digest) {
                return Err(StoreError::Conflict {
                    current: Some(
                        "live files keyring epoch key material or metadata changed since backup verification; take and verify a fresh keyring backup"
                            .to_owned(),
                    ),
                });
            }
        }
        let mut seen_long_lived = HashSet::new();
        if let Some(ll_dir) = open_long_lived_dir(root_dir, false)? {
            for fname in read_dir_names(&ll_dir)? {
                if fname.starts_with('.') {
                    continue;
                }
                if let Some(name) = decode_long_lived_filename(&fname) {
                    if !snapshot.verified_long_lived.contains_key(&name) {
                        return Err(StoreError::Conflict {
                            current: Some(
                                "live files keyring now contains an unverified long-lived key; take and verify a fresh keyring backup"
                                    .to_owned(),
                            ),
                        });
                    }
                    if let Some(expected_digest) = snapshot.verified_long_lived_digests.get(&name) {
                        let live_bytes = read_key_in_dir(&ll_dir, &fname)?;
                        let live_digest: [u8; 32] = Sha256::digest(*live_bytes).into();
                        if !ct_eq_32(&live_digest, expected_digest) {
                            return Err(StoreError::Conflict {
                                current: Some(
                                    "live files keyring long-lived key material changed since backup verification; take and verify a fresh keyring backup"
                                        .to_owned(),
                                ),
                            });
                        }
                    }
                    seen_long_lived.insert(name);
                }
            }
        }
        for name in snapshot.verified_long_lived_digests.keys() {
            if !seen_long_lived.contains(name) {
                return Err(StoreError::Conflict {
                    current: Some(
                        "live files keyring no longer matches a verified long-lived key from the backup copy; take and verify a fresh keyring backup"
                            .to_owned(),
                    ),
                });
            }
        }
        state.last_verified_at_ms = Some(verified_at_ms);
        save_state_for_cleanup(root_dir, &state, prev_len, true)
    })
}

/// Bind both the immutable `period_id` and the 32-byte key material into a SHA-256 fingerprint
/// so `record_files_backup_verified_if_current` catches either metadata or key-byte drift under
/// `keyring.lock`.
fn files_epoch_fingerprint(period_id: u64, key_bytes: &[u8; KEY_BYTES]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"umbel-files-epoch-v1\0");
    h.update(period_id.to_le_bytes());
    h.update(key_bytes);
    h.finalize().into()
}

type LiveEpochEntry = (EpochState, Option<i64>, u64, Zeroizing<[u8; KEY_BYTES]>);
type LiveEpochMap = BTreeMap<(String, String, u64), LiveEpochEntry>;
type LiveKeyMap<K> = BTreeMap<K, Zeroizing<[u8; KEY_BYTES]>>;
type LiveMaterialSnapshot = (u64, LiveEpochMap, LiveKeyMap<String>, HashSet<(u64, u64)>);

/// Snapshot the live generation, every live epoch key's lifecycle state + `retired_at` + material
/// (via the runtime lookup path), every long-lived key's material, and all opened `(dev, ino)`
/// file identities under `keyring.lock` for constant-time backup comparison and hard-link checks.
fn snapshot_live_materials(
    live_keyring: &FilesKeyring,
) -> Result<LiveMaterialSnapshot, StoreError> {
    live_keyring.with_locked_root(|_, root_dir| {
        let (state, state_id) = load_state_with_id(root_dir)?;
        if state.pending_host_rotation {
            return Err(StoreError::Conflict {
                current: Some(
                    "live files keyring has an interrupted host-key rotation; complete host-key rotation before verifying backups"
                        .to_owned(),
                ),
            });
        }
        let mut live_inodes = HashSet::new();
        if let Some(id) = state_id {
            live_inodes.insert(id);
        }
        let mut live_epochs = BTreeMap::new();
        for (map_key, rec) in &state.epochs {
            let Some(live_state) = rec.state.as_live() else {
                // Pending `Creating` or `Destroying` epochs may still have their key file on disk
                // (e.g., after a crash between persisting `Destroying` in `state.json` and wiping/
                // unlinking the file). Record its `(dev, ino)` so an older backup hard-linked to
                // that epoch cannot pass verification and later be wiped in place when destruction
                // resumes.
                if let Some(dir) =
                    open_epoch_dir(root_dir, &rec.backend_id, &rec.schema_name, false)?
                    && let Some(id) = dir.stat_file_id_no_follow(&epoch_filename(rec.epoch))?
                {
                    live_inodes.insert(id);
                }
                continue;
            };
            let expected_key = epoch_map_key(&rec.backend_id, &rec.schema_name, rec.epoch);
            if map_key != &expected_key {
                return Err(StoreError::Corrupt(format!(
                    "live keyring state.epochs map key `{map_key}` does not match `{expected_key}`"
                )));
            }
            let (bytes, file_id) = load_epoch_key_in_root_with_id(
                root_dir,
                &state,
                &rec.backend_id,
                &rec.schema_name,
                rec.epoch,
            )?;
            if let Some(id) = file_id {
                live_inodes.insert(id);
            }
            live_epochs.insert(
                (rec.backend_id.clone(), rec.schema_name.clone(), rec.epoch),
                (live_state, rec.retired_at, rec.period_id, bytes),
            );
        }
        let mut live_long_lived = BTreeMap::new();
        if let Some(dir) = open_long_lived_dir(root_dir, false)? {
            for fname in read_dir_names(&dir)? {
                if fname.starts_with('.') {
                    continue;
                }
                let Some(name) = decode_long_lived_filename(&fname) else {
                    continue;
                };
                let (bytes, file_id) = read_key_in_dir_with_id(&dir, &fname)?;
                if let Some(id) = file_id {
                    live_inodes.insert(id);
                }
                live_long_lived.insert(name, bytes);
            }
        }
        Ok((state.generation, live_epochs, live_long_lived, live_inodes))
    })
}

/// Verify every key file in a copied `files` keyring directory using anchored `O_NOFOLLOW`
/// descriptors, validating `state.epochs` map keys and lifecycle compatibility through the runtime
/// lookup path, rejecting hard links shared with the live keyring, and comparing every live epoch
/// key and long-lived key material against `live_keyring` in constant time.
pub(crate) fn verify_files_keyring_copy_inner(
    copy_dir: &Path,
    live_keyring: &FilesKeyring,
    live_naming_key: &[u8; KEY_BYTES],
    expected_live_epochs: &[(String, String, u64)],
) -> Result<KeyringVerifyReport, StoreError> {
    #[cfg(not(unix))]
    {
        let _ = (
            copy_dir,
            live_keyring,
            live_naming_key,
            expected_live_epochs,
        );
        return Err(StoreError::Invalid(
            "files keyring backup verification is unsupported on non-Unix platforms because hard-link file identity cannot be verified from open descriptors"
                .to_owned(),
        ));
    }
    #[cfg(unix)]
    {
        let root_dir = DirHandle::open_root_readonly(copy_dir)?;
        let (state, copy_state_id) = load_state_with_id(&root_dir)?;
        if state.pending_host_rotation {
            return Err(StoreError::Corrupt(
            "keyring copy was captured during an interrupted host-key rotation; complete host-key rotation and take a fresh backup"
                .to_owned(),
        ));
        }
        let (live_generation, live_epochs, live_long_lived, live_inodes) =
            snapshot_live_materials(live_keyring)?;
        let mut backup_inodes = HashSet::new();
        if let Some(id) = copy_state_id {
            if live_inodes.contains(&id) {
                return Err(StoreError::Invalid(
                    "keyring copy `state.json` is hard-linked to the live keyring; take an independent copy"
                        .to_owned(),
                ));
            }
            backup_inodes.insert(id);
        }
        if state.generation == 0
            || state.generation == u64::MAX
            || state.generation > live_generation
        {
            return Err(StoreError::Corrupt(
                "keyring copy state.generation is out of valid range for live keyring".to_owned(),
            ));
        }

        // Verify every recorded epoch map key matches its record identity and resolves through the
        // exact runtime lookup path (`state.epochs.get(&epoch_map_key(...))`).
        let mut verified_epochs = HashSet::with_capacity(state.epochs.len());
        let mut verified_epoch_digests = BTreeMap::new();
        for (map_key, rec) in &state.epochs {
            let expected_map_key = epoch_map_key(&rec.backend_id, &rec.schema_name, rec.epoch);
            if map_key != &expected_map_key {
                return Err(StoreError::Corrupt(
                    "keyring copy state.epochs map key does not match its record identity"
                        .to_owned(),
                ));
            }
            let Some(copy_state) = rec.state.as_live() else {
                return Err(StoreError::Corrupt(format!(
                    "keyring copy contains incomplete epoch record ({:?})",
                    rec.state
                )));
            };
            match copy_state {
                EpochState::Created | EpochState::Current => {
                    if rec.retired_at.is_some() {
                        return Err(StoreError::Corrupt(
                        "keyring copy non-retired epoch record must not carry a retired_at timestamp"
                            .to_owned(),
                    ));
                    }
                }
                EpochState::Retired => {
                    if rec.retired_at.is_none() {
                        return Err(StoreError::Corrupt(
                            "keyring copy retired epoch record is missing retired_at timestamp"
                                .to_owned(),
                        ));
                    }
                }
            }
            let (copy_bytes, copy_file_id) = load_epoch_key_in_root_with_id(
                &root_dir,
                &state,
                &rec.backend_id,
                &rec.schema_name,
                rec.epoch,
            )
            .map_err(|_| {
                StoreError::Corrupt("keyring copy epoch record failed runtime lookup".to_owned())
            })?;
            if let Some(id) = copy_file_id {
                if live_inodes.contains(&id) {
                    return Err(StoreError::Invalid(
                        "keyring copy epoch key file is hard-linked to the live keyring; take an independent copy"
                            .to_owned(),
                    ));
                }
                if !backup_inodes.insert(id) {
                    return Err(StoreError::Corrupt(
                        "keyring copy epoch key file is hard-linked to another file in the backup copy; take an independent copy"
                            .to_owned(),
                    ));
                }
            }
            if rec.period_id == u64::MAX {
                return Err(StoreError::Corrupt(
                    "keyring copy epoch record period_id is out of valid range".to_owned(),
                ));
            }
            let identity = (rec.backend_id.clone(), rec.schema_name.clone(), rec.epoch);
            if let Some((live_state, live_retired_at, live_period_id, live_bytes)) =
                live_epochs.get(&identity)
            {
                if rec.period_id != *live_period_id {
                    return Err(StoreError::Corrupt(
                        "keyring copy epoch record period_id does not match live keyring"
                            .to_owned(),
                    ));
                }
                if matches!(live_state, EpochState::Created | EpochState::Current)
                    && copy_state == EpochState::Retired
                {
                    return Err(StoreError::Corrupt(format!(
                        "keyring copy epoch record is marked `retired` but live keyring marks it `{live_state:?}`"
                    )));
                }
                if *live_state == EpochState::Retired
                    && copy_state == EpochState::Retired
                    && rec.retired_at != *live_retired_at
                {
                    return Err(StoreError::Corrupt(
                        "keyring copy retired epoch record retired_at does not match live keyring"
                            .to_owned(),
                    ));
                }
                if !ct_eq_32(&copy_bytes, live_bytes) {
                    return Err(StoreError::Corrupt(
                        "keyring copy epoch key material does not match live keyring".to_owned(),
                    ));
                }
            }
            let epoch_digest = files_epoch_fingerprint(rec.period_id, &copy_bytes);
            verified_epoch_digests.insert(identity.clone(), epoch_digest);
            verified_epochs.insert(identity);
        }

        // Ensure every expected live epoch and every live epoch currently in `live_keyring` is
        // present in the backup copy and matched in constant time.
        for expected in expected_live_epochs {
            if !verified_epochs.contains(expected) {
                return Err(StoreError::Corrupt(
                    "keyring copy is missing an expected live epoch".to_owned(),
                ));
            }
            if let Some((_, _, _, live_bytes)) = live_epochs.get(expected) {
                let (copy_bytes, copy_file_id) = load_epoch_key_in_root_with_id(
                    &root_dir,
                    &state,
                    &expected.0,
                    &expected.1,
                    expected.2,
                )
                .map_err(|_| {
                    StoreError::Corrupt(
                        "keyring copy expected live epoch failed runtime lookup".to_owned(),
                    )
                })?;
                if let Some(id) = copy_file_id
                    && live_inodes.contains(&id)
                {
                    return Err(StoreError::Invalid(
                    "keyring copy epoch key file is hard-linked to the live keyring; take an independent copy"
                        .to_owned(),
                ));
                }
                if !ct_eq_32(&copy_bytes, live_bytes) {
                    return Err(StoreError::Corrupt(
                        "keyring copy epoch key material does not match live keyring".to_owned(),
                    ));
                }
            }
        }
        for identity in live_epochs.keys() {
            if !verified_epochs.contains(identity) {
                return Err(StoreError::Corrupt(
                    "keyring copy is missing a live epoch".to_owned(),
                ));
            }
        }
        // Reverse mapping: reject any unrecorded canonical `epoch-<n>.key` file under `epochs/` that
        // is absent from `state.epochs` (restoring it would break the next rotation with `Corrupt`).
        reject_unrecorded_epoch_files(&root_dir, &verified_epochs)?;
        let epoch_keys_verified = verified_epochs.len();

        // Verify every long-lived key file in `long_lived/`, matching live material in constant time.
        let ll_dir = open_long_lived_dir(&root_dir, false)?.ok_or_else(|| {
            StoreError::Corrupt("keyring copy is missing long_lived directory".to_owned())
        })?;
        let mut verified_long_lived = BTreeMap::new();
        let mut verified_long_lived_digests = BTreeMap::new();
        let mut saw_naming = false;
        let mut saw_attest = false;
        let mut saw_state_lookup = false;
        let mut naming_matches_live = false;
        for fname in read_dir_names(&ll_dir)? {
            if fname.starts_with('.') {
                continue;
            }
            let name = decode_long_lived_filename(&fname).ok_or_else(|| {
                StoreError::Corrupt(
                    "unexpected file in keyring copy long_lived/ directory".to_owned(),
                )
            })?;
            let (copy_bytes, copy_file_id) =
                read_key_in_dir_with_id(&ll_dir, &fname).map_err(|_| {
                    StoreError::Corrupt("invalid long-lived key file in keyring copy".to_owned())
                })?;
            if let Some(id) = copy_file_id {
                if live_inodes.contains(&id) {
                    return Err(StoreError::Invalid(
                        "keyring copy long-lived key file is hard-linked to the live keyring; take an independent copy"
                            .to_owned(),
                    ));
                }
                if !backup_inodes.insert(id) {
                    return Err(StoreError::Corrupt(
                        "keyring copy long-lived key file is hard-linked to another file in the backup copy; take an independent copy"
                            .to_owned(),
                    ));
                }
            }
            if let Some(live_bytes) = live_long_lived.get(&name)
                && !ct_eq_32(&copy_bytes, live_bytes)
            {
                return Err(StoreError::Corrupt(
                    "keyring copy long-lived key material does not match live keyring".to_owned(),
                ));
            }
            if name == NAMING_KEY {
                saw_naming = true;
                naming_matches_live = ct_eq_32(&copy_bytes, live_naming_key);
            } else if name == ATTEST_KEY {
                saw_attest = true;
            } else if name == STATE_LOOKUP_KEY {
                saw_state_lookup = true;
            }
            let digest: [u8; 32] = Sha256::digest(*copy_bytes).into();
            verified_long_lived_digests.insert(name.clone(), digest);
            verified_long_lived.insert(name, 1);
        }
        for live_name in live_long_lived.keys() {
            if !verified_long_lived.contains_key(live_name) {
                return Err(StoreError::Corrupt(format!(
                    "keyring copy is missing live long-lived key `{live_name}`"
                )));
            }
        }
        if !saw_naming || !saw_attest || !saw_state_lookup {
            return Err(StoreError::Corrupt(
            "keyring copy is missing required core long-lived keys (`naming`, `attest`, and/or `state_lookup`)"
                .to_owned(),
        ));
        }
        if !naming_matches_live {
            return Err(StoreError::Corrupt(
                "keyring copy `naming` key does not match the live deployment's keyring".to_owned(),
            ));
        }

        Ok(KeyringVerifyReport {
            keyring_kind: KeyringKind::Files,
            source_kind: "files",
            schema_version: state.version,
            root_key_handle: None,
            verified_generation: Some(live_generation),
            long_lived_verified: verified_long_lived.len(),
            epoch_keys_verified,
            period_keys_checked: 0,
            pending_destructions_checked: 0,
            naming_matches_live,
            verified_epochs,
            verified_epoch_digests,
            verified_long_lived,
            verified_long_lived_digests,
            verified_pending_roots: HashSet::new(),
            verified_pending_periods: HashSet::new(),
            verified_creating_periods: HashSet::new(),
            verified_move_reservation: None,
            verified_state_binding: None,
        })
    }
}

fn parse_epoch_filename(name: &str) -> Option<u64> {
    let inner = name.strip_prefix("epoch-")?.strip_suffix(".key")?;
    let epoch = inner.parse::<u64>().ok()?;
    (epoch_filename(epoch) == name).then_some(epoch)
}

#[cfg(unix)]
fn open_epoch_subdir(parent: &DirHandle, name: &str) -> Result<Option<DirHandle>, StoreError> {
    use rustix::fs::{AtFlags, FileType, statat};
    use rustix::io::Errno;

    match statat(&parent.fd, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(st) => match FileType::from_raw_mode(st.st_mode) {
            FileType::Directory => parent.walk_dirs(&[name], false),
            FileType::Symlink => Err(StoreError::invalid(
                "keyring copy refuses symlink in epochs/ directory".to_owned(),
            )),
            _ => Err(StoreError::Corrupt(
                "unexpected non-directory entry in keyring copy epochs/ directory".to_owned(),
            )),
        },
        Err(Errno::NOENT) => Ok(None),
        Err(e) => Err(StoreError::Io(format!(
            "cannot inspect keyring copy epochs/ entry: {e}"
        ))),
    }
}

#[cfg(not(unix))]
fn open_epoch_subdir(parent: &DirHandle, name: &str) -> Result<Option<DirHandle>, StoreError> {
    let p = parent.path.join(name);
    match std::fs::symlink_metadata(&p) {
        Ok(meta) if meta.file_type().is_symlink() => Err(StoreError::invalid(
            "keyring copy refuses symlink in epochs/ directory".to_owned(),
        )),
        Ok(meta) if !meta.is_dir() => Err(StoreError::Corrupt(
            "unexpected non-directory entry in keyring copy epochs/ directory".to_owned(),
        )),
        Ok(_) => parent.walk_dirs(&[name], false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(StoreError::Io(format!(
            "cannot inspect keyring copy epochs/ entry: {e}"
        ))),
    }
}

/// Walk `epochs/<backend_id>/<schema_name>/` through anchored `O_NOFOLLOW` handles and reject any
/// canonical `epoch-<n>.key` file absent from `verified_epochs` (which would cause the next
/// rotation after restore to fail closed with `StoreError::Corrupt`).
fn reject_unrecorded_epoch_files(
    root_dir: &DirHandle,
    verified_epochs: &HashSet<(String, String, u64)>,
) -> Result<(), StoreError> {
    let Some(epochs_dir) = open_epoch_subdir(root_dir, "epochs")? else {
        return Ok(());
    };
    for backend_id in read_dir_names(&epochs_dir)? {
        if backend_id.starts_with('.') {
            continue;
        }
        let Some(backend_dir) = open_epoch_subdir(&epochs_dir, &backend_id)? else {
            continue;
        };
        for schema_name in read_dir_names(&backend_dir)? {
            if schema_name.starts_with('.') {
                continue;
            }
            let Some(schema_dir) = open_epoch_subdir(&backend_dir, &schema_name)? else {
                continue;
            };
            for fname in read_dir_names(&schema_dir)? {
                if fname.starts_with('.') {
                    continue;
                }
                if let Some(epoch) = parse_epoch_filename(&fname) {
                    let identity = (backend_id.clone(), schema_name.clone(), epoch);
                    if !verified_epochs.contains(&identity) {
                        return Err(StoreError::Corrupt(
                            "keyring copy contains unrecorded epoch key file not present in state.json"
                                .to_owned(),
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "files_verify_tests.rs"]
mod tests;
