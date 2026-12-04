//! Single-machine file-backed keyring (`keyring.kind = "files"`, phase 6 specification section
//! 4.7; `instances = "single"` only).
//!
//! Stores epoch keys and long-lived keys as mode `0600` files inside mode `0700` directories,
//! serialized across threads and processes via an exclusive lock on `<root>/keyring.lock`. On
//! Unix every directory traversal and file operation is anchored to verified directory file
//! descriptors via `rustix::fs` (`openat`, `mkdirat`, `linkat`, `renameat`, `unlinkat` with
//! `OFlags::NOFOLLOW | OFlags::DIRECTORY`), eliminating path-resolution TOCTOU races without
//! `unsafe`, and every opened descriptor is checked via `fstat` to be a regular file with no
//! group or other permissions before reading or writing. File-level copies outside Umbel are not
//! bounded by deletion (section 4.7).

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::clock::{PgClock, system_clock};
use crate::keyring::{
    EpochAllocError, EpochAllocOutcome, EpochEntryMeta, EpochState, FORCED_PERIOD_BASE,
    KeyringBackend, KeyringKind, PeriodAllocation, RootKeyInfo,
};
#[path = "files_dir.rs"]
mod dir;
#[path = "files_extended.rs"]
mod extended;
#[path = "files_sweep.rs"]
mod sweep;
use crate::seal::{EpochKey, KEY_BYTES, encode_hex, fill_random};
pub(super) use dir::{DirHandle, verify_regular_0600};

pub use crate::keyring::files_ops::FilesHostRotateError;
use crate::keyring::files_ops::{
    load_epoch_key_in_root, load_state, load_state_with_len, long_lived_filename,
    next_forced_period_id, open_epoch_dir, open_long_lived_dir, read_key_in_dir, save_state,
    save_state_detailed, save_state_for_cleanup, save_state_for_cleanup_detailed,
    save_state_with_headroom, sync_epoch_ancestors, validate_path_segment,
};

pub(super) const STATE_FILE: &str = "state.json";
const LOCK_FILE: &str = "keyring.lock";
pub(super) const MAX_KEY_FILE_BYTES: u64 = KEY_BYTES as u64;
/// Maximum serialized `state.json` size allowed for normal (growing) writes. Reading `state.json`
/// stays uncapped (matching `origin/main`) so any pre-existing oversized v1 keyring opens cleanly
/// and can shrink back below this limit via cleanup.
pub(super) const MAX_STATE_JSON_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FilesKeyringState {
    pub(super) version: u32,
    pub(super) generation: u64,
    pub(super) created_at_ms: i64,
    pub(super) last_verified_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) pending_host_rotation: bool,
    /// Long-lived key names whose first-use publication has been accounted for in `generation`,
    /// so a crash between `create_once_0600` and `save_state` still bumps `generation` on retry.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub(super) long_lived_keys: BTreeSet<String>,
    /// Keyed by `"<backend_id>/<schema_name>/<epoch>"`.
    pub(super) epochs: BTreeMap<String, StoredEpochRecord>,
    /// Active `store-move --state` reservation id blocking `host:*` creation until released.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) move_reservation: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum StoredEpochLifecycle {
    PendingCreate,
    Created,
    Current,
    Retired,
    Destroying,
}

impl StoredEpochLifecycle {
    pub(super) fn as_live(self) -> Option<EpochState> {
        match self {
            Self::Created => Some(EpochState::Created),
            Self::Current => Some(EpochState::Current),
            Self::Retired => Some(EpochState::Retired),
            Self::PendingCreate | Self::Destroying => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StoredEpochRecord {
    pub(super) backend_id: String,
    pub(super) schema_name: String,
    pub(super) epoch: u64,
    pub(super) period_id: u64,
    pub(super) state: StoredEpochLifecycle,
    pub(super) created_at: i64,
    pub(super) switched_at: Option<i64>,
    pub(super) retired_at: Option<i64>,
}

/// Guard holding the in-process mutex, the cross-process `keyring.lock` file lock, and a borrow
/// of the retained anchored handle to the keyring root directory.
struct KeyringLock<'a> {
    root_dir: &'a DirHandle,
    _lock_file: File,
    _mem: MutexGuard<'a, ()>,
}

/// File-backed keyring (`state/keys/keyring/`) for single-machine deployments.
pub struct FilesKeyring {
    root: PathBuf,
    root_dir: DirHandle,
    lock: Mutex<()>,
    clock: Arc<dyn PgClock>,
}

impl std::fmt::Debug for FilesKeyring {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FilesKeyring")
            .field("root", &self.root)
            .finish_non_exhaustive()
    }
}

impl FilesKeyring {
    /// Open or initialize a file keyring directory (`0700` on Unix), walking every path
    /// component with `O_NOFOLLOW` and retaining the verified root directory descriptor across
    /// all subsequent operations.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `root` (or any traversed component) is a symlink or not a
    /// directory; [`StoreError::Io`] on filesystem error.
    pub fn open(root: impl Into<PathBuf>) -> Result<Self, StoreError> {
        Self::open_with_clock(root, system_clock())
    }

    /// Open or initialize a file keyring directory using an explicit [`PgClock`].
    ///
    /// # Errors
    /// Same as [`Self::open`].
    pub fn open_with_clock(
        root: impl Into<PathBuf>,
        clock: Arc<dyn PgClock>,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let root = root.into();
        let root_dir = DirHandle::open_or_create_root(&root)?;

        let keyring = Self {
            root,
            root_dir,
            lock: Mutex::new(()),
            clock,
        };
        {
            let guard = keyring.acquire_lock()?;
            if !guard.root_dir.exists_no_follow(STATE_FILE)? {
                let initial = FilesKeyringState {
                    version: 1,
                    generation: 1,
                    created_at_ms: keyring.clock.now_ms(),
                    last_verified_at_ms: None,
                    pending_host_rotation: false,
                    long_lived_keys: BTreeSet::new(),
                    epochs: BTreeMap::new(),
                    move_reservation: None,
                };
                save_state(guard.root_dir, &initial)?;
            } else {
                let _ = load_state(guard.root_dir)?;
            }
            // Under the lock no publication is under way, so a temporary key file here was left
            // by one that was interrupted (#3982).
            let swept = sweep::sweep_stale_temps(guard.root_dir);
            if swept.failed > 0 {
                tracing::warn!(
                    failed = swept.failed,
                    removed = swept.removed,
                    "the file keyring left temporary files of an interrupted publication in place"
                );
            }
        }
        Ok(keyring)
    }

    /// Rotate every `host:*` long-lived key file stored inside `<root>/long_lived/` with fresh
    /// OS-random 32-byte material, bumping `state.json` `generation`.
    ///
    /// On partial failure after one or more files were already replaced, still persists the bumped
    /// `generation` when possible and returns every committed key name in [`FilesHostRotateError`].
    ///
    /// # Errors
    /// [`FilesHostRotateError`] reporting any committed key replacements and whether `generation`
    /// was durably saved.
    pub fn rotate_host_keys_detailed(&self) -> Result<Vec<String>, FilesHostRotateError> {
        crate::keyring::files_ops::rotate_files_host_keys_detailed(self)
    }

    /// Rotate every `host:*` long-lived key file, discarding partial details on error.
    ///
    /// # Errors
    /// [`StoreError::Io`] / [`StoreError::Corrupt`] / [`StoreError::Invalid`].
    pub fn rotate_host_keys(&self) -> Result<Vec<String>, StoreError> {
        self.rotate_host_keys_detailed().map_err(|e| e.error)
    }

    /// Run a read closure under `keyring.lock` with access to the keyring root path and anchored
    /// root directory handle (used by `files_verify` to snapshot live key materials).
    pub(super) fn with_locked_root<T>(
        &self,
        f: impl FnOnce(&Path, &DirHandle) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        f(&self.root, guard.root_dir)
    }

    fn acquire_lock(&self) -> Result<KeyringLock<'_>, StoreError> {
        let mem = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let lock_file = self.root_dir.open_or_create_0600(LOCK_FILE)?;
        verify_regular_0600(&lock_file, LOCK_FILE)?;
        lock_file.lock().map_err(|err| {
            StoreError::Io(format!(
                "cannot acquire keyring lock {}: {err}",
                self.root.join(LOCK_FILE).display()
            ))
        })?;
        Ok(KeyringLock {
            root_dir: &self.root_dir,
            _lock_file: lock_file,
            _mem: mem,
        })
    }

    fn ensure_epoch_key_impl(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<EpochAllocOutcome, EpochAllocError> {
        let mut allocated = false;
        let wrap_err =
            |allocated: bool, intent_recorded: bool, error: StoreError| EpochAllocError {
                commit_unknown: false,
                allocated,
                intent_recorded,
                metadata_recovered: false,
                cleanup_failed: false,
                orphaned_handle: None,
                cleanup_error: None,
                error,
            };
        umbel_store::blocking::check().map_err(|e| wrap_err(false, false, e))?;
        if epoch == 0 {
            return Err(wrap_err(
                false,
                false,
                StoreError::invalid("epoch must be >= 1"),
            ));
        }
        let guard = self.acquire_lock().map_err(|e| wrap_err(false, false, e))?;
        let (mut state, prev_len) =
            load_state_with_len(guard.root_dir).map_err(|e| wrap_err(false, false, e))?;
        let map_key = epoch_map_key(backend_id, schema_name, epoch);
        let filename = epoch_filename(epoch);
        let dir_opt = open_epoch_dir(guard.root_dir, backend_id, schema_name, false)
            .map_err(|e| wrap_err(false, false, e))?;
        let file_exists = match &dir_opt {
            Some(d) => d
                .exists_no_follow(&filename)
                .map_err(|e| wrap_err(false, false, e))?,
            None => false,
        };

        if let Some(rec) = state.epochs.get(&map_key).cloned() {
            match rec.state {
                StoredEpochLifecycle::Destroying => {
                    return Err(wrap_err(false, false, StoreError::EpochMissing { epoch }));
                }
                StoredEpochLifecycle::PendingCreate => {
                    // Resume interrupted creation recorded in `state.json` before publication.
                    let dir = open_epoch_dir(guard.root_dir, backend_id, schema_name, true)
                        .map_err(|e| wrap_err(false, false, e))?
                        .ok_or_else(|| {
                            wrap_err(
                                false,
                                false,
                                StoreError::Corrupt("failed to open epoch directory".to_owned()),
                            )
                        })?;
                    sync_epoch_ancestors(guard.root_dir, backend_id, schema_name)
                        .map_err(|e| wrap_err(false, false, e))?;
                    let (key, effective_period_id, upgraded_forced) = if dir
                        .exists_no_follow(&filename)
                        .map_err(|e| wrap_err(false, false, e))?
                    {
                        (
                            EpochKey::from_zeroizing(
                                read_key_in_dir(&dir, &filename)
                                    .map_err(|e| wrap_err(false, false, e))?,
                            ),
                            rec.period_id,
                            false,
                        )
                    } else {
                        let (eff_pid, is_forced_upgrade) =
                            if matches!(allocation, PeriodAllocation::FreshNext) {
                                (
                                    next_forced_period_id(&state, backend_id)
                                        .map_err(|e| wrap_err(false, false, e))?,
                                    true,
                                )
                            } else {
                                (rec.period_id, false)
                            };
                        let generated =
                            EpochKey::generate().map_err(|e| wrap_err(false, false, e))?;
                        let k = if !dir
                            .create_once_0600_detailed(&filename, generated.as_bytes())
                            .map_err(|(published, e)| wrap_err(allocated || published, false, e))?
                        {
                            dir.sync_dir().map_err(|e| wrap_err(false, false, e))?;
                            EpochKey::from_zeroizing(
                                read_key_in_dir(&dir, &filename)
                                    .map_err(|e| wrap_err(false, false, e))?,
                            )
                        } else {
                            allocated = true;
                            generated
                        };
                        (k, eff_pid, is_forced_upgrade && allocated)
                    };
                    if let Some(entry) = state.epochs.get_mut(&map_key) {
                        entry.state = StoredEpochLifecycle::Created;
                        if upgraded_forced {
                            entry.period_id = effective_period_id;
                            entry.created_at = self.clock.now_ms();
                        }
                    }
                    save_state_for_cleanup_detailed(guard.root_dir, &state, prev_len, true)
                        .map_err(|(published, e)| EpochAllocError {
                            commit_unknown: false,
                            allocated,
                            intent_recorded: false,
                            metadata_recovered: !allocated && published,
                            cleanup_failed: false,
                            orphaned_handle: None,
                            cleanup_error: None,
                            error: e,
                        })?;
                    return Ok(EpochAllocOutcome {
                        key,
                        period_id: effective_period_id,
                        created: upgraded_forced,
                        published: allocated,
                        metadata_recovered: !allocated,
                    });
                }
                StoredEpochLifecycle::Created
                | StoredEpochLifecycle::Current
                | StoredEpochLifecycle::Retired => {
                    if !file_exists {
                        return Err(wrap_err(false, false, StoreError::EpochMissing { epoch }));
                    }
                    let dir = dir_opt.ok_or_else(|| {
                        wrap_err(
                            false,
                            false,
                            StoreError::Corrupt(
                                "epoch directory missing after positive probe".to_owned(),
                            ),
                        )
                    })?;
                    let bytes =
                        read_key_in_dir(&dir, &filename).map_err(|e| wrap_err(false, false, e))?;
                    return Ok(EpochAllocOutcome {
                        key: EpochKey::from_zeroizing(bytes),
                        period_id: rec.period_id,
                        created: false,
                        published: false,
                        metadata_recovered: false,
                    });
                }
            }
        }

        if file_exists {
            return Err(wrap_err(
                false,
                false,
                StoreError::Corrupt(format!(
                    "epoch {epoch} key file `{filename}` exists without a state.json entry"
                )),
            ));
        }

        // Separate forced periods (`>= FORCED_PERIOD_BASE`) from wall-clock scheduled buckets
        // (`< FORCED_PERIOD_BASE`), matching `PostgresKeyring`.
        let allocate_forced = || next_forced_period_id(&state, backend_id);
        let period_id = match allocation {
            PeriodAllocation::Exact(exact) => exact,
            PeriodAllocation::ActiveOrNext {
                scheduled,
                window_start_ms,
            } => {
                if scheduled >= FORCED_PERIOD_BASE {
                    return Err(wrap_err(
                        false,
                        false,
                        StoreError::invalid("scheduled period_id exceeds scheduled range"),
                    ));
                }
                let has_legacy_early = state.epochs.values().any(|e| {
                    e.backend_id == backend_id
                        && e.period_id == scheduled
                        && e.created_at < window_start_ms
                });
                if has_legacy_early {
                    allocate_forced().map_err(|e| wrap_err(false, false, e))?
                } else {
                    scheduled
                }
            }
            PeriodAllocation::FreshNext => {
                allocate_forced().map_err(|e| wrap_err(false, false, e))?
            }
        };

        // Phase 1: durably record creation intent in `state.json` BEFORE publishing the immutable
        // key file. Track intent persistence separately from key publication so `allocated` is
        // true ONLY once `epoch-<n>.key` is actually linked on disk.
        state.epochs.insert(
            map_key.clone(),
            StoredEpochRecord {
                backend_id: backend_id.to_owned(),
                schema_name: schema_name.to_owned(),
                epoch,
                period_id,
                state: StoredEpochLifecycle::PendingCreate,
                created_at: self.clock.now_ms(),
                switched_at: None,
                retired_at: None,
            },
        );
        save_state_detailed(guard.root_dir, &state)
            .map_err(|(published, e)| wrap_err(false, published, e))?;
        let intent_recorded = true;

        // Phase 2: publish the immutable key file via `linkat` + dir `fsync`.
        let dir = open_epoch_dir(guard.root_dir, backend_id, schema_name, true)
            .map_err(|e| wrap_err(false, intent_recorded, e))?
            .ok_or_else(|| {
                wrap_err(
                    false,
                    intent_recorded,
                    StoreError::Corrupt("failed to open epoch directory".to_owned()),
                )
            })?;
        let key = EpochKey::generate().map_err(|e| wrap_err(false, intent_recorded, e))?;
        if !dir
            .create_once_0600_detailed(&filename, key.as_bytes())
            .map_err(|(published, e)| wrap_err(published, intent_recorded && !published, e))?
        {
            return Err(wrap_err(
                false,
                intent_recorded,
                StoreError::Corrupt(format!(
                    "epoch {epoch} key file `{filename}` already exists on disk"
                )),
            ));
        }
        allocated = true;

        // Phase 3: promote `PendingCreate` -> `Created` in `state.json`.
        if let Some(entry) = state.epochs.get_mut(&map_key) {
            entry.state = StoredEpochLifecycle::Created;
        }
        save_state_detailed(guard.root_dir, &state)
            .map_err(|(_, e)| wrap_err(allocated, false, e))?;
        Ok(EpochAllocOutcome {
            key,
            period_id,
            created: true,
            published: true,
            metadata_recovered: false,
        })
    }
}

pub(super) fn wipe_and_unlink_file_in_dir(
    dir: &DirHandle,
    filename: &str,
) -> Result<(), StoreError> {
    if dir.exists_no_follow(filename)? {
        // Verify regular file + 0600 on the opened descriptor before best-effort overwrite.
        if let Ok(mut file) = dir.open_write_no_follow(filename)
            && verify_regular_0600(&file, filename).is_ok()
        {
            let _ = file.write_all(&[0u8; KEY_BYTES]);
            let _ = file.sync_all();
        }
        dir.unlink_file(filename)?;
    } else {
        // A crash between `unlinkat` and directory `fsync` leaves the directory entry removal
        // un-synced; fsync the directory before clearing any marker.
        dir.sync_dir()?;
    }
    Ok(())
}

pub(super) fn wipe_and_unlink_epoch_file(
    root_dir: &DirHandle,
    backend_id: &str,
    schema_name: &str,
    epoch: u64,
) -> Result<(), StoreError> {
    let filename = epoch_filename(epoch);
    if let Some(dir) = open_epoch_dir(root_dir, backend_id, schema_name, false)? {
        wipe_and_unlink_file_in_dir(&dir, &filename)?;
    }
    Ok(())
}

pub(super) type FileId = (u64, u64);
pub(super) type KeyWithId = (Zeroizing<[u8; KEY_BYTES]>, Option<FileId>);

pub(super) fn epoch_map_key(backend_id: &str, schema_name: &str, epoch: u64) -> String {
    format!("{backend_id}/{schema_name}/{epoch}")
}

pub(super) fn epoch_filename(epoch: u64) -> String {
    format!("epoch-{epoch}.key")
}

impl KeyringBackend for FilesKeyring {
    fn kind(&self) -> KeyringKind {
        KeyringKind::Files
    }

    fn key_service_delay_days(&self) -> Option<u64> {
        None
    }

    fn generation(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        Ok(load_state(guard.root_dir)?.generation)
    }

    fn root_key_info(&self) -> Result<RootKeyInfo, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let state = load_state(guard.root_dir)?;
        Ok(RootKeyInfo {
            handle: None,
            created_at_ms: state.created_at_ms,
            generation: state.generation,
            last_verified_at_ms: state.last_verified_at_ms,
            pending_host_rotation: state.pending_host_rotation,
        })
    }

    fn ensure_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        period_id: u64,
    ) -> Result<EpochKey, StoreError> {
        self.ensure_epoch_key_impl(
            backend_id,
            schema_name,
            epoch,
            PeriodAllocation::Exact(period_id),
        )
        .map(|o| o.key)
        .map_err(|e| e.error)
    }

    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
        self.ensure_epoch_key_impl(backend_id, schema_name, epoch, allocation)
            .map(|o| (o.key, o.period_id))
            .map_err(|e| e.error)
    }

    fn ensure_epoch_key_in_allocation_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<EpochAllocOutcome, EpochAllocError> {
        self.ensure_epoch_key_impl(backend_id, schema_name, epoch, allocation)
    }

    fn load_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let state = load_state(guard.root_dir)?;
        Ok(EpochKey::from_zeroizing(load_epoch_key_in_root(
            guard.root_dir,
            &state,
            backend_id,
            schema_name,
            epoch,
        )?))
    }

    fn mark_epoch_current(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let (mut state, prev_len) = load_state_with_len(guard.root_dir)?;
        let map_key = epoch_map_key(backend_id, schema_name, epoch);
        let entry = state
            .epochs
            .get_mut(&map_key)
            .ok_or(StoreError::EpochMissing { epoch })?;
        if entry.state.as_live().is_none() {
            return Err(StoreError::EpochMissing { epoch });
        }
        entry.state = StoredEpochLifecycle::Current;
        if entry.switched_at.is_none() {
            entry.switched_at = Some(self.clock.now_ms());
        }
        save_state_for_cleanup(guard.root_dir, &state, prev_len, true)
    }

    fn mark_epoch_retired(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        self.mark_epoch_retired_at(backend_id, schema_name, epoch, self.clock.now_ms())
    }

    fn mark_epoch_retired_at(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        retired_at_ms: i64,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let (mut state, prev_len) = load_state_with_len(guard.root_dir)?;
        let map_key = epoch_map_key(backend_id, schema_name, epoch);
        let entry = state
            .epochs
            .get_mut(&map_key)
            .ok_or(StoreError::EpochMissing { epoch })?;
        if entry.state.as_live().is_none() {
            return Err(StoreError::EpochMissing { epoch });
        }
        // Keep the timestamp of an entry already retired; an entry retired now gets `retired_at_ms`
        // even if it carries a stale one from an earlier retirement (#3939).
        if entry.state != StoredEpochLifecycle::Retired || entry.retired_at.is_none() {
            entry.retired_at = Some(retired_at_ms);
        }
        entry.state = StoredEpochLifecycle::Retired;
        save_state_for_cleanup(guard.root_dir, &state, prev_len, true)
    }

    fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let (mut state, prev_len) = load_state_with_len(guard.root_dir)?;
        let map_key = epoch_map_key(backend_id, schema_name, epoch);
        let Some(entry) = state.epochs.get_mut(&map_key) else {
            return Err(StoreError::EpochMissing { epoch });
        };

        // Phase 1: durably record `Destroying` & bump `generation` BEFORE wiping/unlinking the
        // file so reads immediately fail closed and any crash before unlink is recovered by
        // `resume_pending_destructions` or a retried `destroy_epoch_key`.
        if entry.state != StoredEpochLifecycle::Destroying {
            entry.state = StoredEpochLifecycle::Destroying;
            state.generation = state.generation.saturating_add(1);
            save_state_for_cleanup(guard.root_dir, &state, prev_len, true)?;
        }
        let new_gen = state.generation;

        // Phase 2: wipe (verified regular 0600 fd) + unlink + dir fsync.
        wipe_and_unlink_epoch_file(guard.root_dir, backend_id, schema_name, epoch)?;

        // Phase 3: remove the `Destroying` marker once unlink + dir fsync have succeeded.
        state.epochs.remove(&map_key);
        save_state_for_cleanup(guard.root_dir, &state, prev_len, false)?;
        Ok(new_gen)
    }

    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        self.resume_pending_destructions_detailed(None)
            .map(|v| v.len())
            .map_err(|e| e.error)
    }

    fn resume_pending_destructions_detailed(
        &self,
        scope: Option<(&str, &str)>,
    ) -> Result<Vec<(String, String, u64)>, crate::keyring::ResumeDestructionsError> {
        crate::keyring::files_ops::resume_files_pending_destructions_detailed(self, scope)
    }

    fn finish_pending_epoch_destruction(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let (mut state, prev_len) = load_state_with_len(guard.root_dir)?;
        let map_key = epoch_map_key(backend_id, schema_name, epoch);
        if state
            .epochs
            .get(&map_key)
            .is_none_or(|rec| rec.state != StoredEpochLifecycle::Destroying)
        {
            return Ok(false);
        }
        wipe_and_unlink_epoch_file(guard.root_dir, backend_id, schema_name, epoch)?;
        state.epochs.remove(&map_key);
        save_state_for_cleanup(guard.root_dir, &state, prev_len, false)?;
        Ok(true)
    }

    fn purge_pending_creates(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<usize, StoreError> {
        crate::keyring::files_ops::purge_files_pending_creates(self, backend_id, schema_name)
    }

    fn list_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<Vec<EpochEntryMeta>, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let state = load_state(guard.root_dir)?;
        let mut out: Vec<EpochEntryMeta> = state
            .epochs
            .values()
            .filter(|e| e.backend_id == backend_id && e.schema_name == schema_name)
            .filter_map(|e| {
                let live = e.state.as_live()?;
                Some(EpochEntryMeta {
                    epoch: e.epoch,
                    period_id: e.period_id,
                    state: live,
                    created_at: e.created_at,
                    switched_at: e.switched_at,
                    retired_at: e.retired_at,
                })
            })
            .collect();
        out.sort_by_key(|e| e.epoch);
        Ok(out)
    }

    fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let state = load_state(guard.root_dir)?;
        Ok(state
            .epochs
            .values()
            .filter(|e| e.state.as_live().is_some())
            .map(|e| (e.backend_id.clone(), e.schema_name.clone(), e.epoch))
            .collect())
    }

    fn max_period_id(&self, backend_id: &str) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let state = load_state(guard.root_dir)?;
        Ok(state
            .epochs
            .values()
            .filter(|e| e.backend_id == backend_id && e.state.as_live().is_some())
            .map(|e| e.period_id)
            .max()
            .unwrap_or(0))
    }

    fn get_or_create_long_lived(
        &self,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        umbel_store::blocking::check()?;
        let filename = long_lived_filename(name)?;
        let guard = self.acquire_lock()?;
        if name.starts_with("host:")
            && let Some(active_move) = load_state(guard.root_dir)?.move_reservation
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is reserved by in-flight store-move --state `{active_move}`; refusing to import host key `{name}`"
                )),
            });
        }
        let dir = open_long_lived_dir(guard.root_dir, true)?
            .ok_or_else(|| StoreError::Corrupt("failed to open long_lived directory".to_owned()))?;
        let (mut state, prev_len) = load_state_with_len(guard.root_dir)?;
        if dir.exists_no_follow(&filename)? {
            let bytes = read_key_in_dir(&dir, &filename)?;
            // If a prior process crashed between `linkat` and syncing `long_lived/` or updating
            // `state.json`, fsync `long_lived/` BEFORE recording the name in `state.json` and
            // returning the key so a subsequent power loss cannot lose the directory entry.
            if state.long_lived_keys.insert(name.to_owned()) {
                dir.sync_dir()?;
                state.generation = state.generation.saturating_add(1);
                // Allow bounded headroom for backfilling an already-existing v1 key name so
                // existing keys stay readable and durably bump `generation` even at 16 MiB.
                let headroom = u64::try_from(name.len()).unwrap_or(0).saturating_add(64);
                save_state_with_headroom(guard.root_dir, &state, prev_len, headroom)?;
            }
            return Ok(bytes);
        }
        // Check `MAX_STATE_JSON_BYTES` capacity BEFORE creating a brand-new key file on disk so a
        // `TooLarge` refusal can never leave an untracked file in `long_lived/`.
        state.long_lived_keys.insert(name.to_owned());
        state.generation = state.generation.saturating_add(1);
        let prospective_bytes = serde_json::to_vec_pretty(&state)
            .map_err(|err| StoreError::Io(format!("cannot serialize keyring state: {err}")))?;
        if prospective_bytes.len() as u64 > MAX_STATE_JSON_BYTES {
            return Err(StoreError::TooLarge(format!(
                "keyring state.json would exceed the {MAX_STATE_JSON_BYTES}-byte limit ({} bytes)",
                prospective_bytes.len()
            )));
        }
        if name.starts_with("host:")
            && let Some(active_move) = load_state(guard.root_dir)?.move_reservation
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is reserved by in-flight store-move --state `{active_move}`; refusing to create host key `{name}`"
                )),
            });
        }
        let mut bytes = Zeroizing::new([0u8; KEY_BYTES]);
        fill_random(&mut *bytes)?;
        let created = dir.create_once_0600(&filename, &*bytes)?;
        let result = if created {
            bytes
        } else {
            dir.sync_dir()?;
            read_key_in_dir(&dir, &filename)?
        };
        guard
            .root_dir
            .atomic_replace_0600(STATE_FILE, &prospective_bytes)?;
        Ok(result)
    }

    fn load_long_lived(
        &self,
        name: &str,
    ) -> Result<Option<Zeroizing<[u8; KEY_BYTES]>>, StoreError> {
        umbel_store::blocking::check()?;
        let filename = long_lived_filename(name)?;
        let guard = self.acquire_lock()?;
        let Some(dir) = open_long_lived_dir(guard.root_dir, false)? else {
            return Ok(None);
        };
        if !dir.exists_no_follow(&filename)? {
            return Ok(None);
        }
        Ok(Some(read_key_in_dir(&dir, &filename)?))
    }

    fn import_long_lived(&self, name: &str, key: &[u8; KEY_BYTES]) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let filename = long_lived_filename(name)?;
        let guard = self.acquire_lock()?;
        if name.starts_with("host:")
            && let Some(active_move) = load_state(guard.root_dir)?.move_reservation
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "keyring is reserved by in-flight store-move --state `{active_move}`; refusing to import host key `{name}`"
                )),
            });
        }
        let dir = open_long_lived_dir(guard.root_dir, true)?
            .ok_or_else(|| StoreError::Corrupt("failed to open long_lived directory".to_owned()))?;
        if dir.exists_no_follow(&filename)? {
            let existing = read_key_in_dir(&dir, &filename)?;
            if *existing == *key {
                return Ok(());
            }
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "long-lived key `{name}` already exists with different material"
                )),
            });
        }
        if !dir.create_once_0600(&filename, key)? {
            let existing = read_key_in_dir(&dir, &filename)?;
            if *existing != *key {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "long-lived key `{name}` already exists with different material"
                    )),
                });
            }
        }
        let mut state = load_state(guard.root_dir)?;
        state.generation = state.generation.saturating_add(1);
        save_state(guard.root_dir, &state)
    }

    fn import_extended_long_lived(
        &self,
        base: &str,
        bytes: &[u8],
        required_move: Option<(&str, &str, Option<&super::StateAuthorityProof>)>,
    ) -> Result<(), StoreError> {
        if required_move.is_some() {
            return Err(StoreError::Invalid(
                "move-fenced host-key import requires a PostgreSQL keyring".to_owned(),
            ));
        }
        extended::import_extended(self, base, bytes)
    }

    fn get_or_create_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        extended::get_or_create_extended(self, base)
    }

    fn load_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        extended::load_extended(self, base)
    }

    fn find_long_lived_with_prefix(&self, prefix: &str) -> Result<Option<String>, StoreError> {
        extended::find_with_prefix(self, prefix)
    }

    fn reserve_host_key_move(
        &self,
        move_id: &str,
        _attempt_token: &str,
        _expected_sealed_token: Option<&str>,
        _authority: Option<&super::StateAuthorityProof>,
    ) -> Result<bool, StoreError> {
        extended::reserve_host_key_move(self, move_id)
    }

    fn active_host_key_move(&self) -> Result<Option<String>, StoreError> {
        extended::active_host_key_move(self)
    }

    fn inspect_move_status_bound(
        &self,
        _authority: &super::StateAuthorityProof,
    ) -> Result<(Option<String>, bool), StoreError> {
        let active = extended::active_host_key_move(self)?;
        let has_host = extended::find_with_prefix(self, "host:")?.is_some();
        Ok((active, has_host))
    }

    fn release_host_key_move(
        &self,
        move_id: &str,
        require_empty_host_keys: bool,
        _expected_open_token: &str,
        _alt_expected_open_token: Option<&str>,
        _authority: Option<&super::StateAuthorityProof>,
    ) -> Result<bool, StoreError> {
        extended::release_host_key_move(self, move_id, require_empty_host_keys)
    }

    fn release_sealed_host_key_move(
        &self,
        proof: &super::VerifiedReceiptReleaseProof,
    ) -> Result<(), StoreError> {
        let _ = extended::release_host_key_move(self, &proof.move_id, false)?;
        Ok(())
    }

    fn cleanup_scratch_schema_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let mut state = load_state(guard.root_dir)?;
        let keys_to_remove: Vec<(String, u64)> = state
            .epochs
            .iter()
            .filter(|(_, e)| e.backend_id == backend_id && e.schema_name == schema_name)
            .map(|(k, e)| (k.clone(), e.epoch))
            .collect();
        let mut removed = 0_u64;
        for (map_key, epoch) in keys_to_remove {
            if let Some(entry) = state.epochs.get_mut(&map_key) {
                entry.state = StoredEpochLifecycle::Destroying;
            }
            save_state(guard.root_dir, &state)?;
            wipe_and_unlink_epoch_file(guard.root_dir, backend_id, schema_name, epoch)?;
            state.epochs.remove(&map_key);
            state.generation = state.generation.saturating_add(1);
            save_state(guard.root_dir, &state)?;
            removed = removed.saturating_add(1);
        }
        // Sweep any unpublished temporary key files (e.g. `.epoch-1.key.tmp-...`) or orphaned
        // epoch files left inside this scratch schema's dedicated epoch directory by a SIGKILL.
        if let Some(dir) = open_epoch_dir(guard.root_dir, backend_id, schema_name, false)? {
            for fname in dir.list_entry_names()? {
                let is_epoch_file = fname.ends_with(".key") || fname.contains(".key.tmp-");
                if is_epoch_file {
                    if let Ok(mut file) = dir.open_write_no_follow(&fname)
                        && verify_regular_0600(&file, &fname).is_ok()
                    {
                        let zeros = [0u8; KEY_BYTES];
                        let _ = file.write_all(&zeros).and_then(|()| file.sync_all());
                    }
                    dir.unlink_file(&fname)?;
                    removed = removed.saturating_add(1);
                }
            }
        }
        Ok(removed)
    }

    fn scratch_schema_backend_ids(&self, schema_name: &str) -> Result<Vec<String>, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let state = load_state(guard.root_dir)?;
        let mut backends: Vec<String> = state
            .epochs
            .values()
            .filter(|e| e.schema_name == schema_name)
            .map(|e| e.backend_id.clone())
            .collect();
        if let Some(epochs_root) = guard.root_dir.walk_dirs(&["epochs"], false)? {
            for alias in epochs_root.list_entry_names()? {
                if validate_path_segment("backend_id", &alias).is_err() {
                    continue;
                }
                if let Some(dir) = open_epoch_dir(guard.root_dir, &alias, schema_name, false)?
                    && dir
                        .list_entry_names()?
                        .iter()
                        .any(|f| f.ends_with(".key") || f.contains(".key.tmp-"))
                {
                    backends.push(alias);
                }
            }
        }
        backends.sort();
        backends.dedup();
        Ok(backends)
    }

    fn has_certify_long_lived_keys(&self, namespace: &str) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        if namespace.is_empty()
            || !namespace
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(StoreError::invalid("invalid certify key namespace"));
        }
        let hex_prefix = encode_hex(format!("certify:{namespace}:").as_bytes());
        let tmp_prefix = format!(".{hex_prefix}");
        let guard = self.acquire_lock()?;
        let Some(dir) = open_long_lived_dir(guard.root_dir, false)? else {
            return Ok(false);
        };
        Ok(dir.list_entry_names()?.iter().any(|fname| {
            (fname.starts_with(&hex_prefix) && fname.ends_with(".key"))
                || (fname.starts_with(&tmp_prefix) && fname.contains(".key.tmp-"))
        }))
    }

    fn cleanup_certify_long_lived_keys(&self, namespace: &str) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        if namespace.is_empty()
            || !namespace
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err(StoreError::invalid("invalid certify key namespace"));
        }
        let hex_prefix = encode_hex(format!("certify:{namespace}:").as_bytes());
        let tmp_prefix = format!(".{hex_prefix}");
        let guard = self.acquire_lock()?;
        let Some(dir) = open_long_lived_dir(guard.root_dir, false)? else {
            return Ok(0);
        };
        let names = dir.list_entry_names()?;
        let mut removed = 0_u64;
        for fname in names {
            let is_published = fname.starts_with(&hex_prefix) && fname.ends_with(".key");
            let is_temp = fname.starts_with(&tmp_prefix) && fname.contains(".key.tmp-");
            if is_published || is_temp {
                if let Ok(mut file) = dir.open_write_no_follow(&fname)
                    && verify_regular_0600(&file, &fname).is_ok()
                {
                    let zeros = [0u8; KEY_BYTES];
                    let _ = file.write_all(&zeros).and_then(|()| file.sync_all());
                }
                dir.unlink_file(&fname)?;
                removed = removed.saturating_add(1);
            }
        }
        if removed > 0 {
            let mut state = load_state(guard.root_dir)?;
            state.generation = state.generation.saturating_add(1);
            save_state(guard.root_dir, &state)?;
        }
        Ok(removed)
    }

    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let (mut state, prev_len) = load_state_with_len(guard.root_dir)?;
        if state.pending_host_rotation {
            return Err(StoreError::Conflict {
                current: Some(
                    "live files keyring has an interrupted host-key rotation; complete host-key rotation before verifying backups"
                        .to_owned(),
                ),
            });
        }
        state.last_verified_at_ms = Some(verified_at_ms);
        save_state_for_cleanup(guard.root_dir, &state, prev_len, true)
    }

    fn record_backup_verified_if_current(
        &self,
        verified_at_ms: i64,
        snapshot: &crate::keyring::VerifiedBackupSnapshot,
    ) -> Result<(), StoreError> {
        crate::keyring::files_verify::record_files_backup_verified_if_current(
            self,
            verified_at_ms,
            snapshot,
        )
    }

    fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        crate::keyring::files_ops::copy_files_epoch_keys(
            guard.root_dir,
            self.clock.now_ms(),
            backend_id,
            src_schema,
            dst_schema,
            epochs,
        )
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn test_keyring() -> (tempfile::TempDir, FilesKeyring) {
        let dir = tempfile::tempdir().expect("tempdir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
                .expect("chmod 0700");
        }
        let kr = FilesKeyring::open(dir.path()).expect("open files keyring");
        (dir, kr)
    }

    #[test]
    fn cleanup_scratch_schema_epochs_sweeps_pending_create_and_temp_files() {
        let (dir, kr) = test_keyring();
        let prod_schema = "us_prod_schema_keep";
        let scratch_schema = "us_scratch_schema_drop";
        kr.ensure_epoch_key("pg", prod_schema, 1, 1)
            .expect("create prod epoch");
        kr.ensure_epoch_key("old-alias", scratch_schema, 1, 1)
            .expect("create scratch epoch 1");

        // Simulate a SIGKILL mid-create: inject a `PendingCreate` entry for epoch 2 + unpublished
        // `.epoch-2.key.tmp-deadbeef` + orphaned `epoch-3.key` inside the scratch epoch dir.
        {
            let guard = kr.acquire_lock().expect("lock keyring");
            let mut state = load_state(guard.root_dir).expect("load state");
            state.epochs.insert(
                epoch_map_key("old-alias", scratch_schema, 2),
                StoredEpochRecord {
                    backend_id: "old-alias".to_owned(),
                    schema_name: scratch_schema.to_owned(),
                    epoch: 2,
                    period_id: 2,
                    state: StoredEpochLifecycle::PendingCreate,
                    created_at: 1,
                    switched_at: None,
                    retired_at: None,
                },
            );
            save_state(guard.root_dir, &state).expect("save pending state");
            let ep_dir = open_epoch_dir(guard.root_dir, "old-alias", scratch_schema, true)
                .expect("open epoch dir")
                .expect("epoch dir exists");
            ep_dir
                .atomic_replace_0600(".epoch-2.key.tmp-deadbeef01234567", &[0x55; KEY_BYTES])
                .expect("write temp epoch key");
            ep_dir
                .atomic_replace_0600("epoch-3.key", &[0x66; KEY_BYTES])
                .expect("write orphan epoch key");
        }

        assert_eq!(
            kr.scratch_schema_backend_ids(scratch_schema)
                .expect("discover scratch aliases"),
            vec!["old-alias".to_owned()]
        );

        let removed = kr
            .cleanup_scratch_schema_epochs("old-alias", scratch_schema)
            .expect("cleanup scratch schema epochs");
        assert!(
            removed >= 3,
            "expected all scratch entries/files removed, got {removed}"
        );

        // Scratch state entries and epoch files must all be gone.
        let guard = kr.acquire_lock().expect("lock keyring");
        let state = load_state(guard.root_dir).expect("load state");
        assert!(
            state
                .epochs
                .values()
                .all(|e| !(e.backend_id == "old-alias" && e.schema_name == scratch_schema)),
            "scratch epochs must be absent from state.json"
        );
        let ep_dir = open_epoch_dir(guard.root_dir, "old-alias", scratch_schema, false)
            .expect("open epoch dir")
            .expect("epoch dir");
        assert!(
            ep_dir
                .list_entry_names()
                .expect("list epoch dir")
                .is_empty(),
            "all scratch epoch .key and .key.tmp-* files must be unlinked"
        );
        // Unrelated production epoch must remain intact.
        drop(guard);
        assert_eq!(
            kr.list_epochs("pg", prod_schema).expect("list prod").len(),
            1
        );
        let _ = dir;
    }

    #[test]
    fn cleanup_certify_long_lived_keys_sweeps_published_and_temp_files() {
        let (dir, kr) = test_keyring();
        let ns = "us_scratch_ll_drop";
        let prod_name = "host:approval";
        let scratch_name = format!("certify:{ns}:host:approval");
        kr.get_or_create_long_lived(prod_name)
            .expect("create prod long-lived key");
        kr.get_or_create_long_lived(&scratch_name)
            .expect("create scratch long-lived key");

        // Simulate a SIGKILL leaving an unpublished `.{hex}.key.tmp-*` file beside the published key.
        let scratch_leaf = long_lived_filename(&scratch_name).expect("leaf");
        let tmp_name = format!(".{scratch_leaf}.tmp-feedface01234567");
        {
            let guard = kr.acquire_lock().expect("lock keyring");
            let ll_dir = open_long_lived_dir(guard.root_dir, true)
                .expect("open long-lived dir")
                .expect("long-lived dir");
            ll_dir
                .atomic_replace_0600(&tmp_name, &[0x77; KEY_BYTES])
                .expect("write temp long-lived key");
        }

        assert!(
            kr.has_certify_long_lived_keys(ns)
                .expect("detect certify long-lived keys")
        );

        let removed = kr
            .cleanup_certify_long_lived_keys(ns)
            .expect("cleanup certify long-lived keys");
        assert_eq!(
            removed, 2,
            "must remove both published and temp certify key files"
        );
        assert!(
            !kr.has_certify_long_lived_keys(ns)
                .expect("no certify keys left after cleanup")
        );

        let guard = kr.acquire_lock().expect("lock keyring");
        let ll_dir = open_long_lived_dir(guard.root_dir, false)
            .expect("open long-lived dir")
            .expect("long-lived dir");
        let names = ll_dir.list_entry_names().expect("list long-lived dir");
        assert!(!names.contains(&scratch_leaf));
        assert!(!names.contains(&tmp_name));
        let prod_leaf = long_lived_filename(prod_name).expect("prod leaf");
        assert!(names.contains(&prod_leaf), "production key must remain");
        let _ = dir;
    }
}
