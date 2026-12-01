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

use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::keyring::{
    EpochEntryMeta, EpochState, KeyringBackend, KeyringKind, PeriodAllocation, RootKeyInfo,
};
use crate::keyservice::now_ms;
use crate::seal::{EpochKey, KEY_BYTES, encode_hex, fill_random};

const STATE_FILE: &str = "state.json";
const LOCK_FILE: &str = "keyring.lock";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilesKeyringState {
    version: u32,
    generation: u64,
    created_at_ms: i64,
    last_verified_at_ms: Option<i64>,
    /// Keyed by `"<backend_id>/<schema_name>/<epoch>"`.
    epochs: BTreeMap<String, StoredEpochRecord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum StoredEpochLifecycle {
    PendingCreate,
    Created,
    Current,
    Retired,
    Destroying,
}

impl StoredEpochLifecycle {
    fn as_live(self) -> Option<EpochState> {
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
struct StoredEpochRecord {
    backend_id: String,
    schema_name: String,
    epoch: u64,
    period_id: u64,
    state: StoredEpochLifecycle,
    created_at: i64,
    switched_at: Option<i64>,
    retired_at: Option<i64>,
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
        umbel_store::blocking::check()?;
        let root = root.into();
        let root_dir = DirHandle::open_or_create_root(&root)?;

        let keyring = Self {
            root,
            root_dir,
            lock: Mutex::new(()),
        };
        {
            let guard = keyring.acquire_lock()?;
            if !guard.root_dir.exists_no_follow(STATE_FILE)? {
                let initial = FilesKeyringState {
                    version: 1,
                    generation: 1,
                    created_at_ms: now_ms(),
                    last_verified_at_ms: None,
                    epochs: BTreeMap::new(),
                };
                save_state(guard.root_dir, &initial)?;
            } else {
                let _ = load_state(guard.root_dir)?;
            }
        }
        Ok(keyring)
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
    ) -> Result<(EpochKey, u64), StoreError> {
        umbel_store::blocking::check()?;
        if epoch == 0 {
            return Err(StoreError::invalid("epoch must be >= 1"));
        }
        let guard = self.acquire_lock()?;
        let mut state = load_state(guard.root_dir)?;
        let map_key = epoch_map_key(backend_id, schema_name, epoch);
        let filename = epoch_filename(epoch);
        let dir_opt = open_epoch_dir(guard.root_dir, backend_id, schema_name, false)?;
        let file_exists = match &dir_opt {
            Some(d) => d.exists_no_follow(&filename)?,
            None => false,
        };

        if let Some(rec) = state.epochs.get(&map_key).cloned() {
            match rec.state {
                StoredEpochLifecycle::Destroying => {
                    return Err(StoreError::EpochMissing { epoch });
                }
                StoredEpochLifecycle::PendingCreate => {
                    // Resume interrupted creation recorded in `state.json` before publication.
                    let dir = open_epoch_dir(guard.root_dir, backend_id, schema_name, true)?
                        .ok_or_else(|| {
                            StoreError::Corrupt("failed to open epoch directory".to_owned())
                        })?;
                    // Ensure every ancestor directory entry (`root`, `epochs`, `<backend_id>`,
                    // `<schema_name>`) is durably synced before promoting `state.json`, covering a
                    // prior crash right after `mkdirat` or `linkat` before parent `fsync`.
                    sync_epoch_ancestors(guard.root_dir, backend_id, schema_name)?;
                    let key = if dir.exists_no_follow(&filename)? {
                        EpochKey::from_zeroizing(read_key_in_dir(&dir, &filename)?)
                    } else {
                        let generated = EpochKey::generate()?;
                        if !dir.create_once_0600(&filename, generated.as_bytes())? {
                            dir.sync_dir()?;
                            EpochKey::from_zeroizing(read_key_in_dir(&dir, &filename)?)
                        } else {
                            generated
                        }
                    };
                    if let Some(entry) = state.epochs.get_mut(&map_key) {
                        entry.state = StoredEpochLifecycle::Created;
                    }
                    save_state(guard.root_dir, &state)?;
                    return Ok((key, rec.period_id));
                }
                StoredEpochLifecycle::Created
                | StoredEpochLifecycle::Current
                | StoredEpochLifecycle::Retired => {
                    if !file_exists {
                        // Recorded epoch whose key file disappeared: fail closed instead of
                        // silently regenerating mismatched key material.
                        return Err(StoreError::EpochMissing { epoch });
                    }
                    let dir = dir_opt.ok_or_else(|| {
                        StoreError::Corrupt(
                            "epoch directory missing after positive probe".to_owned(),
                        )
                    })?;
                    let bytes = read_key_in_dir(&dir, &filename)?;
                    return Ok((EpochKey::from_zeroizing(bytes), rec.period_id));
                }
            }
        }

        if file_exists {
            // Unrecorded key file already exists on disk without a `PendingCreate` marker:
            // never adopt or overwrite unexplained key material.
            return Err(StoreError::Corrupt(format!(
                "epoch {epoch} key file `{filename}` exists without a state.json entry"
            )));
        }

        // Include all persisted reservations (`PendingCreate`, live, `Destroying`) when
        // computing `FreshNext` so another space cannot collide with an interrupted creation's
        // reserved period id; `ActiveOrNext` uses live entries clamped against `scheduled`.
        let max_reserved_period = state
            .epochs
            .values()
            .filter(|e| e.backend_id == backend_id)
            .map(|e| e.period_id)
            .max()
            .unwrap_or(0);
        let max_live_period = state
            .epochs
            .values()
            .filter(|e| e.backend_id == backend_id && e.state.as_live().is_some())
            .map(|e| e.period_id)
            .max()
            .unwrap_or(0);
        // `FilesKeyring` stores standalone epoch key files with no period-level wrapping keys to
        // destroy, so `ActiveOrNext` clamps to `max_live_period.max(scheduled)` while `FreshNext`
        // allocates `max_reserved_period + 1` atomically under `keyring.lock`.
        let period_id = match allocation {
            PeriodAllocation::Exact(exact) => exact,
            PeriodAllocation::ActiveOrNext { scheduled } => max_live_period.max(scheduled),
            PeriodAllocation::FreshNext => max_reserved_period
                .checked_add(1)
                .ok_or_else(|| StoreError::Corrupt("period_id overflow".to_owned()))?,
        };

        // Phase 1: durably record creation intent in `state.json` BEFORE publishing the immutable
        // key file so a crash between publication and promotion can resume cleanly.
        state.epochs.insert(
            map_key.clone(),
            StoredEpochRecord {
                backend_id: backend_id.to_owned(),
                schema_name: schema_name.to_owned(),
                epoch,
                period_id,
                state: StoredEpochLifecycle::PendingCreate,
                created_at: now_ms(),
                switched_at: None,
                retired_at: None,
            },
        );
        save_state(guard.root_dir, &state)?;

        // Phase 2: publish the immutable key file via `linkat` + dir `fsync`.
        let dir = open_epoch_dir(guard.root_dir, backend_id, schema_name, true)?
            .ok_or_else(|| StoreError::Corrupt("failed to open epoch directory".to_owned()))?;
        let key = EpochKey::generate()?;
        if !dir.create_once_0600(&filename, key.as_bytes())? {
            return Err(StoreError::Corrupt(format!(
                "epoch {epoch} key file `{filename}` already exists on disk"
            )));
        }

        // Phase 3: promote `PendingCreate` -> `Created` in `state.json`.
        if let Some(entry) = state.epochs.get_mut(&map_key) {
            entry.state = StoredEpochLifecycle::Created;
        }
        save_state(guard.root_dir, &state)?;
        Ok((key, period_id))
    }
}

fn wipe_and_unlink_epoch_file(
    root_dir: &DirHandle,
    backend_id: &str,
    schema_name: &str,
    epoch: u64,
) -> Result<(), StoreError> {
    let filename = epoch_filename(epoch);
    if let Some(dir) = open_epoch_dir(root_dir, backend_id, schema_name, false)? {
        if dir.exists_no_follow(&filename)? {
            // Verify regular file + 0600 on the opened descriptor before best-effort overwrite.
            if let Ok(mut file) = dir.open_write_no_follow(&filename)
                && verify_regular_0600(&file, &filename).is_ok()
            {
                let _ = file.write_all(&[0u8; KEY_BYTES]);
                let _ = file.sync_all();
            }
            dir.unlink_file(&filename)?;
        } else {
            // A crash between `unlinkat` and directory `fsync` leaves the directory entry removal
            // un-synced; fsync the epoch directory before clearing the `Destroying` marker.
            dir.sync_dir()?;
        }
    }
    Ok(())
}

fn load_state(root_dir: &DirHandle) -> Result<FilesKeyringState, StoreError> {
    let bytes = root_dir.read_strict_file(STATE_FILE)?;
    let state: FilesKeyringState = serde_json::from_slice(&bytes)
        .map_err(|err| StoreError::Corrupt(format!("corrupt keyring state.json: {err}")))?;
    if state.version != 1 {
        return Err(StoreError::SchemaMismatch {
            found: state.version,
            supported: 1,
        });
    }
    Ok(state)
}

fn save_state(root_dir: &DirHandle, state: &FilesKeyringState) -> Result<(), StoreError> {
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|err| StoreError::Io(format!("cannot serialize keyring state: {err}")))?;
    root_dir.atomic_replace_0600(STATE_FILE, &bytes)
}

fn open_epoch_dir(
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

/// Fsync `root_dir`, `epochs`, `epochs/<backend_id>`, and `epochs/<backend_id>/<schema_name>` so
/// recovery after a crash between `mkdirat`/`linkat` and parent `fsync` guarantees durability of
/// every directory entry along the epoch path before advancing `state.json`.
fn sync_epoch_ancestors(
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

fn open_long_lived_dir(
    root_dir: &DirHandle,
    create: bool,
) -> Result<Option<DirHandle>, StoreError> {
    root_dir.walk_dirs(&["long_lived"], create)
}

fn read_key_in_dir(
    dir: &DirHandle,
    filename: &str,
) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
    let bytes = Zeroizing::new(dir.read_strict_file(filename)?);
    if bytes.len() != KEY_BYTES {
        return Err(StoreError::Corrupt(format!(
            "key file `{filename}` has length {} (expected {KEY_BYTES})",
            bytes.len()
        )));
    }
    let mut out = Zeroizing::new([0u8; KEY_BYTES]);
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn epoch_map_key(backend_id: &str, schema_name: &str, epoch: u64) -> String {
    format!("{backend_id}/{schema_name}/{epoch}")
}

fn epoch_filename(epoch: u64) -> String {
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
        .map(|(key, _)| key)
    }

    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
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
        let map_key = epoch_map_key(backend_id, schema_name, epoch);
        let Some(rec) = state.epochs.get(&map_key) else {
            return Err(StoreError::EpochMissing { epoch });
        };
        if rec.state.as_live().is_none() {
            return Err(StoreError::EpochMissing { epoch });
        }
        let Some(dir) = open_epoch_dir(guard.root_dir, backend_id, schema_name, false)? else {
            return Err(StoreError::EpochMissing { epoch });
        };
        let filename = epoch_filename(epoch);
        if !dir.exists_no_follow(&filename)? {
            return Err(StoreError::EpochMissing { epoch });
        }
        Ok(EpochKey::from_zeroizing(read_key_in_dir(&dir, &filename)?))
    }

    fn mark_epoch_current(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let mut state = load_state(guard.root_dir)?;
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
            entry.switched_at = Some(now_ms());
        }
        save_state(guard.root_dir, &state)
    }

    fn mark_epoch_retired(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let mut state = load_state(guard.root_dir)?;
        let map_key = epoch_map_key(backend_id, schema_name, epoch);
        let entry = state
            .epochs
            .get_mut(&map_key)
            .ok_or(StoreError::EpochMissing { epoch })?;
        if entry.state.as_live().is_none() {
            return Err(StoreError::EpochMissing { epoch });
        }
        entry.state = StoredEpochLifecycle::Retired;
        if entry.retired_at.is_none() {
            entry.retired_at = Some(now_ms());
        }
        save_state(guard.root_dir, &state)
    }

    fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let mut state = load_state(guard.root_dir)?;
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
            save_state(guard.root_dir, &state)?;
        }
        let new_gen = state.generation;

        // Phase 2: wipe (verified regular 0600 fd) + unlink + dir fsync.
        wipe_and_unlink_epoch_file(guard.root_dir, backend_id, schema_name, epoch)?;

        // Phase 3: remove the `Destroying` marker once unlink + dir fsync have succeeded.
        state.epochs.remove(&map_key);
        save_state(guard.root_dir, &state)?;
        Ok(new_gen)
    }

    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let mut state = load_state(guard.root_dir)?;
        let pending: Vec<(String, String, String, u64)> = state
            .epochs
            .iter()
            .filter(|(_, rec)| rec.state == StoredEpochLifecycle::Destroying)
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
            return Ok(0);
        }
        let mut finished = 0usize;
        for (map_key, backend_id, schema_name, epoch) in pending {
            wipe_and_unlink_epoch_file(guard.root_dir, &backend_id, &schema_name, epoch)?;
            state.epochs.remove(&map_key);
            finished += 1;
        }
        save_state(guard.root_dir, &state)?;
        Ok(finished)
    }

    fn finish_pending_epoch_destruction(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let mut state = load_state(guard.root_dir)?;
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
        save_state(guard.root_dir, &state)?;
        Ok(true)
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
        let dir = open_long_lived_dir(guard.root_dir, true)?
            .ok_or_else(|| StoreError::Corrupt("failed to open long_lived directory".to_owned()))?;
        if dir.exists_no_follow(&filename)? {
            return read_key_in_dir(&dir, &filename);
        }
        let mut bytes = Zeroizing::new([0u8; KEY_BYTES]);
        fill_random(&mut *bytes)?;
        if dir.create_once_0600(&filename, &*bytes)? {
            Ok(bytes)
        } else {
            read_key_in_dir(&dir, &filename)
        }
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

    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let guard = self.acquire_lock()?;
        let mut state = load_state(guard.root_dir)?;
        state.last_verified_at_ms = Some(verified_at_ms);
        save_state(guard.root_dir, &state)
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
        let mut state = load_state(guard.root_dir)?;
        let Some(src_dir) = open_epoch_dir(guard.root_dir, backend_id, src_schema, false)? else {
            return Err(StoreError::EpochMissing {
                epoch: epochs.first().copied().unwrap_or(1),
            });
        };
        let dst_dir =
            open_epoch_dir(guard.root_dir, backend_id, dst_schema, true)?.ok_or_else(|| {
                StoreError::Corrupt("failed to open destination epoch dir".to_owned())
            })?;
        let now = now_ms();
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
            dst_dir.atomic_replace_0600(&filename, &*raw)?;
            let dst_key = epoch_map_key(backend_id, dst_schema, ep);
            state.epochs.insert(
                dst_key,
                StoredEpochRecord {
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
        save_state(guard.root_dir, &state)
    }
}

fn validate_path_segment(label: &str, value: &str) -> Result<(), StoreError> {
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
fn long_lived_filename(name: &str) -> Result<String, StoreError> {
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

fn temp_name(leaf: &str) -> Result<String, StoreError> {
    let mut rand_suffix = [0u8; 8];
    fill_random(&mut rand_suffix)?;
    Ok(format!(".{leaf}.tmp-{}", encode_hex(&rand_suffix)))
}

#[cfg(unix)]
fn verify_regular_0600(file: &File, label: &str) -> Result<(), StoreError> {
    use std::os::unix::fs::PermissionsExt;
    let meta = file
        .metadata()
        .map_err(|err| StoreError::Io(format!("cannot stat `{label}`: {err}")))?;
    if !meta.is_file() {
        return Err(StoreError::invalid(format!(
            "keyring entry `{label}` is not a regular file"
        )));
    }
    let mode = meta.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(StoreError::invalid(format!(
            "keyring file `{label}` has overly permissive mode {mode:04o} (expected 0600)"
        )));
    }
    Ok(())
}

#[cfg(not(unix))]
fn verify_regular_0600(file: &File, label: &str) -> Result<(), StoreError> {
    let meta = file
        .metadata()
        .map_err(|err| StoreError::Io(format!("cannot stat `{label}`: {err}")))?;
    if !meta.is_file() {
        return Err(StoreError::invalid(format!(
            "keyring entry `{label}` is not a regular file"
        )));
    }
    Ok(())
}

#[cfg(unix)]
struct DirHandle {
    fd: rustix::fd::OwnedFd,
}

#[cfg(unix)]
impl DirHandle {
    fn open_or_create_root(path: &Path) -> Result<Self, StoreError> {
        use std::path::Component;

        use rustix::fs::{CWD, Mode, OFlags, fchmod, fsync, mkdirat, openat};
        use rustix::io::Errno;

        let is_abs = path.is_absolute();
        let mut cur_fd = openat(
            CWD,
            if is_abs { "/" } else { "." },
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| map_errno(path, e))?;

        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut saw_normal = false;
        for comp in path.components() {
            match comp {
                Component::RootDir | Component::CurDir => continue,
                Component::ParentDir | Component::Prefix(_) => {
                    return Err(StoreError::invalid(format!(
                        "keyring root path `{}` must not contain `..` components",
                        path.display()
                    )));
                }
                Component::Normal(seg) => {
                    let is_first = !saw_normal;
                    saw_normal = true;
                    let next = match openat(&cur_fd, seg, dir_flags, Mode::empty()) {
                        Ok(fd) => fd,
                        Err(Errno::NOENT) => {
                            match mkdirat(&cur_fd, seg, Mode::RWXU) {
                                Ok(()) | Err(Errno::EXIST) => {}
                                Err(e) => return Err(map_errno(path, e)),
                            }
                            let fd = openat(&cur_fd, seg, dir_flags, Mode::empty())
                                .map_err(|e| map_errno(path, e))?;
                            fchmod(&fd, Mode::RWXU).map_err(|e| {
                                StoreError::Io(format!("cannot chmod 0700 {}: {e}", path.display()))
                            })?;
                            fsync(&cur_fd).map_err(|e| {
                                StoreError::Io(format!(
                                    "cannot fsync parent dir for {}: {e}",
                                    path.display()
                                ))
                            })?;
                            fd
                        }
                        #[cfg(target_os = "macos")]
                        Err(Errno::LOOP | Errno::NOTDIR)
                            if is_abs
                                && is_first
                                && matches!(seg.to_str(), Some("var" | "tmp" | "etc")) =>
                        {
                            // macOS mounts `/var`, `/tmp`, and `/etc` as OS-managed root symlinks
                            // into `/private/*`; walk `/private/<seg>` with `O_NOFOLLOW`.
                            let priv_fd = openat(&cur_fd, "private", dir_flags, Mode::empty())
                                .map_err(|e| map_errno(path, e))?;
                            openat(&priv_fd, seg, dir_flags, Mode::empty())
                                .map_err(|e| map_errno(path, e))?
                        }
                        Err(err) => {
                            let _ = is_first;
                            return Err(map_errno(path, err));
                        }
                    };
                    cur_fd = next;
                }
            }
        }
        if !saw_normal {
            return Err(StoreError::invalid(format!(
                "keyring root path `{}` must name a directory",
                path.display()
            )));
        }
        fchmod(&cur_fd, Mode::RWXU)
            .map_err(|e| StoreError::Io(format!("cannot chmod 0700 {}: {e}", path.display())))?;
        Ok(Self { fd: cur_fd })
    }

    fn sync_dir(&self) -> Result<(), StoreError> {
        rustix::fs::fsync(&self.fd)
            .map_err(|e| StoreError::Io(format!("cannot fsync keyring dir: {e}")))
    }

    fn walk_dirs(&self, segments: &[&str], create: bool) -> Result<Option<Self>, StoreError> {
        use rustix::fs::{Mode, OFlags, fchmod, fsync, mkdirat, openat};
        use rustix::io::Errno;

        let mut cur_fd = self
            .fd
            .try_clone()
            .map_err(|e| StoreError::Io(format!("cannot dup dir fd: {e}")))?;
        for &seg in segments {
            let next = match openat(
                &cur_fd,
                seg,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            ) {
                Ok(fd) => fd,
                Err(Errno::NOENT) if create => {
                    match mkdirat(&cur_fd, seg, Mode::RWXU) {
                        Ok(()) | Err(Errno::EXIST) => {}
                        Err(e) => return Err(map_errno(Path::new(seg), e)),
                    }
                    let fd = openat(
                        &cur_fd,
                        seg,
                        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                        Mode::empty(),
                    )
                    .map_err(|e| map_errno(Path::new(seg), e))?;
                    fchmod(&fd, Mode::RWXU)
                        .map_err(|e| StoreError::Io(format!("cannot chmod 0700 `{seg}`: {e}")))?;
                    fsync(&cur_fd).map_err(|e| {
                        StoreError::Io(format!("cannot fsync parent dir for `{seg}`: {e}"))
                    })?;
                    fd
                }
                Err(Errno::NOENT) => return Ok(None),
                Err(e) => return Err(map_errno(Path::new(seg), e)),
            };
            cur_fd = next;
        }
        Ok(Some(Self { fd: cur_fd }))
    }

    fn exists_no_follow(&self, name: &str) -> Result<bool, StoreError> {
        use rustix::fs::{AtFlags, FileType, statat};
        use rustix::io::Errno;

        match statat(&self.fd, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) => {
                if FileType::from_raw_mode(st.st_mode) == FileType::Symlink {
                    return Err(StoreError::invalid(format!(
                        "keyring refuses symlink `{name}`"
                    )));
                }
                Ok(true)
            }
            Err(Errno::NOENT) => Ok(false),
            Err(e) => Err(map_errno(Path::new(name), e)),
        }
    }

    fn open_or_create_0600(&self, name: &str) -> Result<File, StoreError> {
        use rustix::fs::{Mode, OFlags, openat};
        let fd = openat(
            &self.fd,
            name,
            OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )
        .map_err(|e| map_errno(Path::new(name), e))?;
        Ok(File::from(fd))
    }

    fn open_write_no_follow(&self, name: &str) -> Result<File, StoreError> {
        use rustix::fs::{Mode, OFlags, openat};
        let fd = openat(
            &self.fd,
            name,
            OFlags::WRONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| map_errno(Path::new(name), e))?;
        Ok(File::from(fd))
    }

    fn read_strict_file(&self, name: &str) -> Result<Vec<u8>, StoreError> {
        use rustix::fs::{Mode, OFlags, openat};
        let fd = openat(
            &self.fd,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| map_errno(Path::new(name), e))?;
        let mut file = File::from(fd);
        verify_regular_0600(&file, name)?;
        let mut buf = Vec::new();
        file.read_to_end(&mut buf)
            .map_err(|err| StoreError::Io(format!("cannot read `{name}`: {err}")))?;
        Ok(buf)
    }

    fn create_temp_0600(&self, tmp: &str, bytes: &[u8]) -> Result<(), StoreError> {
        use rustix::fs::{AtFlags, Mode, OFlags, openat, unlinkat};
        let fd = openat(
            &self.fd,
            tmp,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )
        .map_err(|e| map_errno(Path::new(tmp), e))?;
        let mut file = File::from(fd);
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|err| {
                let _ = unlinkat(&self.fd, tmp, AtFlags::empty());
                StoreError::Io(format!("cannot write `{tmp}`: {err}"))
            })?;
        Ok(())
    }

    /// Publish an immutable key file once inside this anchored directory (`linkat`, never
    /// overwriting an existing entry) and `fsync` the directory descriptor.
    fn create_once_0600(&self, name: &str, bytes: &[u8]) -> Result<bool, StoreError> {
        use rustix::fs::{AtFlags, fsync, linkat, unlinkat};
        use rustix::io::Errno;

        let tmp = temp_name(name)?;
        self.create_temp_0600(&tmp, bytes)?;
        let link_res = linkat(&self.fd, &tmp, &self.fd, name, AtFlags::empty());
        let _ = unlinkat(&self.fd, &tmp, AtFlags::empty());
        match link_res {
            Ok(()) => {
                fsync(&self.fd)
                    .map_err(|e| StoreError::Io(format!("cannot fsync keyring dir: {e}")))?;
                Ok(true)
            }
            Err(Errno::EXIST) => Ok(false),
            Err(e) => Err(map_errno(Path::new(name), e)),
        }
    }

    /// Atomically replace mutable metadata (`state.json`) inside this anchored directory via
    /// `renameat` + directory `fsync`.
    fn atomic_replace_0600(&self, name: &str, bytes: &[u8]) -> Result<(), StoreError> {
        use rustix::fs::{AtFlags, fsync, renameat, unlinkat};
        let _ = self.exists_no_follow(name)?;
        let tmp = temp_name(name)?;
        self.create_temp_0600(&tmp, bytes)?;
        if let Err(e) = renameat(&self.fd, &tmp, &self.fd, name) {
            let _ = unlinkat(&self.fd, &tmp, AtFlags::empty());
            return Err(map_errno(Path::new(name), e));
        }
        fsync(&self.fd).map_err(|e| StoreError::Io(format!("cannot fsync keyring dir: {e}")))?;
        Ok(())
    }

    fn unlink_file(&self, name: &str) -> Result<(), StoreError> {
        use rustix::fs::{AtFlags, fsync, unlinkat};
        unlinkat(&self.fd, name, AtFlags::empty()).map_err(|e| map_errno(Path::new(name), e))?;
        fsync(&self.fd).map_err(|e| StoreError::Io(format!("cannot fsync keyring dir: {e}")))?;
        Ok(())
    }
}

#[cfg(unix)]
fn map_errno(path: &Path, err: rustix::io::Errno) -> StoreError {
    use rustix::io::Errno;
    if matches!(err, Errno::LOOP | Errno::NOTDIR) {
        return StoreError::invalid(format!(
            "keyring refuses symlink or non-directory at {}",
            path.display()
        ));
    }
    StoreError::Io(format!("filesystem error at {}: {err}", path.display()))
}

#[cfg(not(unix))]
struct DirHandle {
    path: PathBuf,
}

#[cfg(not(unix))]
impl DirHandle {
    fn open_or_create_root(path: &Path) -> Result<Self, StoreError> {
        if let Ok(meta) = std::fs::symlink_metadata(path)
            && meta.file_type().is_symlink()
        {
            return Err(StoreError::invalid(format!(
                "keyring refuses symlink at {}",
                path.display()
            )));
        }
        std::fs::create_dir_all(path)
            .map_err(|e| StoreError::Io(format!("cannot create {}: {e}", path.display())))?;
        Ok(Self {
            path: path.to_path_buf(),
        })
    }

    fn sync_dir(&self) -> Result<(), StoreError> {
        Ok(())
    }

    fn walk_dirs(&self, segments: &[&str], create: bool) -> Result<Option<Self>, StoreError> {
        let mut cur = self.path.clone();
        for &seg in segments {
            cur.push(seg);
            match std::fs::symlink_metadata(&cur) {
                Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                    return Err(StoreError::invalid(format!(
                        "keyring refuses symlink or non-directory at {}",
                        cur.display()
                    )));
                }
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    if !create {
                        return Ok(None);
                    }
                    std::fs::create_dir(&cur).map_err(|err| {
                        StoreError::Io(format!("cannot create {}: {err}", cur.display()))
                    })?;
                }
                Err(e) => {
                    return Err(StoreError::Io(format!(
                        "cannot stat {}: {e}",
                        cur.display()
                    )));
                }
            }
        }
        Ok(Some(Self { path: cur }))
    }

    fn exists_no_follow(&self, name: &str) -> Result<bool, StoreError> {
        let p = self.path.join(name);
        match std::fs::symlink_metadata(&p) {
            Ok(meta) if meta.file_type().is_symlink() => Err(StoreError::invalid(format!(
                "keyring refuses symlink at {}",
                p.display()
            ))),
            Ok(_) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(StoreError::Io(format!("cannot stat {}: {e}", p.display()))),
        }
    }

    fn open_or_create_0600(&self, name: &str) -> Result<File, StoreError> {
        let _ = self.exists_no_follow(name)?;
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.path.join(name))
            .map_err(|e| StoreError::Io(format!("cannot open `{name}`: {e}")))
    }

    fn open_write_no_follow(&self, name: &str) -> Result<File, StoreError> {
        let _ = self.exists_no_follow(name)?;
        std::fs::OpenOptions::new()
            .write(true)
            .open(self.path.join(name))
            .map_err(|e| StoreError::Io(format!("cannot open `{name}`: {e}")))
    }

    fn read_strict_file(&self, name: &str) -> Result<Vec<u8>, StoreError> {
        let _ = self.exists_no_follow(name)?;
        let mut file = File::open(self.path.join(name))
            .map_err(|e| StoreError::Io(format!("cannot open `{name}`: {e}")))?;
        verify_regular_0600(&file, name)?;
        let mut buf = Vec::new();
        file.read_to_end(&mut buf)
            .map_err(|e| StoreError::Io(format!("cannot read `{name}`: {e}")))?;
        Ok(buf)
    }

    fn create_once_0600(&self, name: &str, bytes: &[u8]) -> Result<bool, StoreError> {
        let target = self.path.join(name);
        let tmp = self.path.join(temp_name(name)?);
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| StoreError::Io(format!("cannot create {}: {e}", tmp.display())))?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                StoreError::Io(format!("cannot write {}: {e}", tmp.display()))
            })?;
        drop(file);
        let res = std::fs::hard_link(&tmp, &target);
        let _ = std::fs::remove_file(&tmp);
        match res {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(e) => Err(StoreError::Io(format!(
                "cannot publish {}: {e}",
                target.display()
            ))),
        }
    }

    fn atomic_replace_0600(&self, name: &str, bytes: &[u8]) -> Result<(), StoreError> {
        let target = self.path.join(name);
        let tmp = self.path.join(temp_name(name)?);
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| StoreError::Io(format!("cannot create {}: {e}", tmp.display())))?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                StoreError::Io(format!("cannot write {}: {e}", tmp.display()))
            })?;
        drop(file);
        std::fs::rename(&tmp, &target).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            StoreError::Io(format!("cannot rename {}: {e}", target.display()))
        })
    }

    fn unlink_file(&self, name: &str) -> Result<(), StoreError> {
        std::fs::remove_file(self.path.join(name))
            .map_err(|e| StoreError::Io(format!("cannot remove `{name}`: {e}")))
    }
}
