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
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::keyring::{
    EpochEntryMeta, EpochState, KeyringBackend, KeyringKind, PeriodAllocation, RootKeyInfo,
};

#[path = "files_dir.rs"]
mod dir;
#[path = "files_extended.rs"]
mod extended;
use crate::keyservice::now_ms;
use crate::seal::{EpochKey, KEY_BYTES, encode_hex, fill_random};
use dir::{DirHandle, verify_regular_0600};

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

    fn import_long_lived(&self, name: &str, key: &[u8; KEY_BYTES]) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let filename = long_lived_filename(name)?;
        let guard = self.acquire_lock()?;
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

    fn import_extended_long_lived(&self, base: &str, bytes: &[u8]) -> Result<(), StoreError> {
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
        || name.len() > 96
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
