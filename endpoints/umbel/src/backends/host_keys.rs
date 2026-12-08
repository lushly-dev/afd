//! Two-phase atomic rotation of local host key files under `state/keys/` (`store-rekey
//! --host-keys`, phase 6 specification, section 4.7 step 3 and section 5.2).
//!
//! Replaces existing `approval.key`, `confirmation.key`, `cursor.key`, `relay.key`, `person.key`,
//! `limits.key` (32 OS-random bytes each) and `http.token` (64 lowercase hex chars = 32 OS-random
//! bytes) via two-phase staging:
//! 1. [`StagedHostKeys::stage`] anchors `state/keys/` with `O_NOFOLLOW | O_DIRECTORY` on Unix,
//!    verifies every target via `AT_SYMLINK_NOFOLLOW` (skipping ONLY `NotFound`; refusing symlinks,
//!    non-regular files, and inspection errors), and writes synced mode-`0600` temp files inside
//!    the anchored directory BEFORE any external keyring mutation commits.
//! 2. [`StagedHostKeys::commit`] atomically renames each staged temp file into place via
//!    `renameat` and syncs the directory. Dropping uncommitted [`StagedHostKeys`] cleans up every
//!    staged temp file without modifying any live key.
//!
//! Never prints, logs, or returns any key bytes.

use std::io::Write;
use std::path::Path;
#[cfg(not(any(unix, windows)))]
use std::path::PathBuf;

use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::workspace::KEY_BYTES;

/// Standard local host key files rotated by `store-rekey hostKeys=true` (section 5.2).
const LOCAL_KEY_NAMES: &[&str] = &[
    "approval",
    "confirmation",
    "cursor",
    "relay",
    "person",
    "limits",
];

fn fill_os_random(buf: &mut [u8]) -> Result<(), StoreError> {
    getrandom::fill(buf).map_err(|e| StoreError::Io(format!("OS random source failed: {e}")))
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Anchored handle to `state/keys/` (directory descriptor on Unix, pinned non-deletable directory
/// handle on Windows, validated path elsewhere).
struct KeysDir {
    #[cfg(unix)]
    fd: std::os::fd::OwnedFd,
    #[cfg(windows)]
    dir: std::fs::File,
    #[cfg(not(any(unix, windows)))]
    path: PathBuf,
}

impl KeysDir {
    #[cfg(unix)]
    fn open_existing(workspace_root: &Path) -> Result<Option<Self>, StoreError> {
        use rustix::fs::{CWD, Mode, OFlags, openat};
        use rustix::io::Errno;

        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let root_fd = openat(
            CWD,
            workspace_root,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| {
            StoreError::Io(format!(
                "cannot open workspace root `{}`: {e}",
                workspace_root.display()
            ))
        })?;
        let state_fd = match openat(&root_fd, "state", dir_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(StoreError::Invalid(
                    "refusing to rotate host keys: `state` is a symlink or not a directory"
                        .to_owned(),
                ));
            }
            Err(e) => {
                return Err(StoreError::Io(format!("cannot open `state`: {e}")));
            }
        };
        let keys_fd = match openat(&state_fd, "keys", dir_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(StoreError::Invalid(
                    "refusing to rotate host keys: `state/keys` is a symlink or not a directory"
                        .to_owned(),
                ));
            }
            Err(e) => {
                return Err(StoreError::Io(format!("cannot open `state/keys`: {e}")));
            }
        };
        Ok(Some(Self { fd: keys_fd }))
    }

    #[cfg(windows)]
    fn open_existing(workspace_root: &Path) -> Result<Option<Self>, StoreError> {
        let state_dir = workspace_root.join("state");
        let state_handle = match umbel_windows::security::open_pinned_dir_no_reparse(&state_dir) {
            Ok(h) => h,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {
                return Err(StoreError::Invalid(
                    "refusing to rotate host keys: `state` is a reparse point or not a directory"
                        .to_owned(),
                ));
            }
            Err(e) => return Err(StoreError::Io(format!("cannot open `state`: {e}"))),
        };
        match umbel_windows::security::open_pinned_subdir_in_dir(&state_handle, "keys") {
            Ok(dir) => Ok(Some(Self { dir })),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => Err(StoreError::Invalid(
                "refusing to rotate host keys: `state/keys` is a reparse point or not a directory"
                    .to_owned(),
            )),
            Err(e) => Err(StoreError::Io(format!("cannot open `state/keys`: {e}"))),
        }
    }

    #[cfg(not(any(unix, windows)))]
    fn open_existing(workspace_root: &Path) -> Result<Option<Self>, StoreError> {
        let state_dir = workspace_root.join("state");
        match std::fs::symlink_metadata(&state_dir) {
            Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => {
                return Err(StoreError::Invalid(
                    "refusing to rotate host keys: `state` is a symlink or not a directory"
                        .to_owned(),
                ));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(StoreError::Io(format!("cannot stat `state`: {e}"))),
        }
        let keys_dir = state_dir.join("keys");
        match std::fs::symlink_metadata(&keys_dir) {
            Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => {
                return Err(StoreError::Invalid(
                    "refusing to rotate host keys: `state/keys` is a symlink or not a directory"
                        .to_owned(),
                ));
            }
            Ok(_) => Ok(Some(Self { path: keys_dir })),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(StoreError::Io(format!("cannot stat `state/keys`: {e}"))),
        }
    }

    /// Inspect `filename` without following symlinks. Returns `Ok(true)` iff it exists as a
    /// regular file, `Ok(false)` ONLY on `NotFound`, and `Err` on symlink, non-regular file, or
    /// any permission/I/O error.
    #[cfg(unix)]
    fn inspect_regular_no_follow(&self, filename: &str) -> Result<bool, StoreError> {
        use rustix::fs::{AtFlags, FileType, statat};
        use rustix::io::Errno;

        match statat(&self.fd, filename, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) => {
                let ft = FileType::from_raw_mode(st.st_mode);
                if ft != FileType::RegularFile {
                    return Err(StoreError::Invalid(format!(
                        "refusing to rotate non-regular host key `state/keys/{filename}`"
                    )));
                }
                Ok(true)
            }
            Err(Errno::NOENT) => Ok(false),
            Err(e) => Err(StoreError::Io(format!(
                "cannot inspect host key `state/keys/{filename}`: {e}"
            ))),
        }
    }

    #[cfg(windows)]
    fn inspect_regular_no_follow(&self, filename: &str) -> Result<bool, StoreError> {
        match umbel_windows::security::open_regular_secret_in_dir(&self.dir, filename) {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::InvalidInput | std::io::ErrorKind::PermissionDenied
                ) =>
            {
                Err(StoreError::Invalid(format!(
                    "refusing to rotate host key `state/keys/{filename}`: {e}"
                )))
            }
            Err(e) => Err(StoreError::Io(format!(
                "cannot inspect host key `state/keys/{filename}`: {e}"
            ))),
        }
    }

    #[cfg(not(any(unix, windows)))]
    fn inspect_regular_no_follow(&self, filename: &str) -> Result<bool, StoreError> {
        let target = self.path.join(filename);
        match std::fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                    return Err(StoreError::Invalid(format!(
                        "refusing to rotate non-regular host key `state/keys/{filename}`"
                    )));
                }
                Ok(true)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(StoreError::Io(format!(
                "cannot inspect host key `state/keys/{filename}`: {e}"
            ))),
        }
    }

    #[cfg(unix)]
    fn write_temp_0600(&self, tmp_name: &str, bytes: &[u8]) -> Result<(), StoreError> {
        use rustix::fs::{Mode, OFlags, openat};
        let mode = Mode::from_raw_mode(0o600);
        let fd = openat(
            &self.fd,
            tmp_name,
            OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            mode,
        )
        .map_err(|e| StoreError::Io(format!("create staged host key `{tmp_name}`: {e}")))?;
        let mut file = std::fs::File::from(fd);
        let write_res = file.write_all(bytes).and_then(|()| file.sync_all());
        drop(file);
        if let Err(err) = write_res {
            let _ = self.unlink_quiet(tmp_name);
            return Err(StoreError::Io(format!(
                "write staged host key `{tmp_name}`: {err}"
            )));
        }
        Ok(())
    }

    #[cfg(windows)]
    fn write_temp_0600(&self, tmp_name: &str, bytes: &[u8]) -> Result<(), StoreError> {
        let mut file = umbel_windows::security::create_owner_only_file_in_dir(&self.dir, tmp_name)
            .map_err(|e| StoreError::Io(format!("create staged host key `{tmp_name}`: {e}")))?;
        let write_res = file.write_all(bytes).and_then(|()| file.sync_all());
        drop(file);
        if let Err(err) = write_res {
            let _ = self.unlink_quiet(tmp_name);
            return Err(StoreError::Io(format!(
                "write staged host key `{tmp_name}`: {err}"
            )));
        }
        Ok(())
    }

    #[cfg(not(any(unix, windows)))]
    fn write_temp_0600(&self, tmp_name: &str, bytes: &[u8]) -> Result<(), StoreError> {
        let tmp_path = self.path.join(tmp_name);
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp_path)
            .map_err(|e| StoreError::Io(format!("create staged host key `{tmp_name}`: {e}")))?;
        let write_res = file.write_all(bytes).and_then(|()| file.sync_all());
        drop(file);
        if let Err(err) = write_res {
            let _ = self.unlink_quiet(tmp_name);
            return Err(StoreError::Io(format!(
                "write staged host key `{tmp_name}`: {err}"
            )));
        }
        Ok(())
    }

    #[cfg(unix)]
    fn rename_over(&self, tmp_name: &str, target_name: &str) -> Result<(), StoreError> {
        rustix::fs::renameat(&self.fd, tmp_name, &self.fd, target_name).map_err(|e| {
            StoreError::Io(format!("replace host key `state/keys/{target_name}`: {e}"))
        })
    }

    #[cfg(windows)]
    fn rename_over(&self, tmp_name: &str, target_name: &str) -> Result<(), StoreError> {
        let src = umbel_windows::security::child_path_in_dir(&self.dir, tmp_name)
            .map_err(|e| StoreError::Io(format!("resolve staged host key `{tmp_name}`: {e}")))?;
        let dst = umbel_windows::security::child_path_in_dir(&self.dir, target_name)
            .map_err(|e| StoreError::Io(format!("resolve host key `{target_name}`: {e}")))?;
        std::fs::rename(src, dst).map_err(|e| {
            StoreError::Io(format!("replace host key `state/keys/{target_name}`: {e}"))
        })
    }

    #[cfg(not(any(unix, windows)))]
    fn rename_over(&self, tmp_name: &str, target_name: &str) -> Result<(), StoreError> {
        std::fs::rename(self.path.join(tmp_name), self.path.join(target_name)).map_err(|e| {
            StoreError::Io(format!("replace host key `state/keys/{target_name}`: {e}"))
        })
    }

    #[cfg(unix)]
    fn sync_dir(&self) -> Result<(), StoreError> {
        rustix::fs::fsync(&self.fd).map_err(|e| StoreError::Io(format!("fsync `state/keys/`: {e}")))
    }

    #[cfg(not(unix))]
    fn sync_dir(&self) -> Result<(), StoreError> {
        Ok(())
    }

    #[cfg(unix)]
    fn sweep_stale_rekey_temps(&self) {
        use rustix::fs::{Dir, Mode, OFlags, openat};
        let Ok(dup) = openat(
            &self.fd,
            ".",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        ) else {
            return;
        };
        let Ok(mut dir) = Dir::new(dup) else {
            return;
        };
        let mut names = Vec::new();
        while let Some(Ok(entry)) = dir.read() {
            if let Ok(name) = entry.file_name().to_str()
                && name.starts_with('.')
                && name.contains(".rekey-")
            {
                names.push(name.to_owned());
            }
        }
        for name in names {
            let _ = self.unlink_quiet(&name);
        }
    }

    #[cfg(windows)]
    fn sweep_stale_rekey_temps(&self) {
        let Ok(dir_path) = umbel_windows::security::final_path_of_dir(&self.dir) else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&dir_path) else {
            return;
        };
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str()
                && name.starts_with('.')
                && name.contains(".rekey-")
            {
                let _ = self.unlink_quiet(name);
            }
        }
    }

    #[cfg(not(any(unix, windows)))]
    fn sweep_stale_rekey_temps(&self) {
        let Ok(entries) = std::fs::read_dir(&self.path) else {
            return;
        };
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str()
                && name.starts_with('.')
                && name.contains(".rekey-")
            {
                let _ = self.unlink_quiet(name);
            }
        }
    }

    #[cfg(unix)]
    fn unlink_quiet(&self, name: &str) -> std::io::Result<()> {
        rustix::fs::unlinkat(&self.fd, name, rustix::fs::AtFlags::empty())
            .map_err(std::io::Error::from)
    }

    #[cfg(windows)]
    fn unlink_quiet(&self, name: &str) -> std::io::Result<()> {
        let p = umbel_windows::security::child_path_in_dir(&self.dir, name)?;
        std::fs::remove_file(p)
    }

    #[cfg(not(any(unix, windows)))]
    fn unlink_quiet(&self, name: &str) -> std::io::Result<()> {
        std::fs::remove_file(self.path.join(name))
    }
}

/// Generation marker atomically updated right after `state/keys/http.token` on `store-rekey
/// hostKeys=true`. Running HTTP servers watch this marker so explicit rotations reload
/// `http.token` immediately while uncoordinated in-place overwrites of `http.token` are still
/// refused.
pub(crate) const HTTP_TOKEN_GENERATION_FILE: &str = "http.token.generation";
const REKEY_LOCK_FILE: &str = ".rekey.lock";

static HOST_KEY_ROTATE_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl KeysDir {
    #[cfg(unix)]
    fn acquire_rekey_lock(&self) -> Result<std::fs::File, StoreError> {
        use rustix::fs::{Mode, OFlags, openat};
        use std::os::unix::fs::PermissionsExt;
        let fd = openat(
            &self.fd,
            REKEY_LOCK_FILE,
            OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_raw_mode(0o600),
        )
        .map_err(|e| StoreError::Io(format!("open host-key rekey lock: {e}")))?;
        let file = std::fs::File::from(fd);
        let meta = file
            .metadata()
            .map_err(|e| StoreError::Io(format!("stat host-key rekey lock: {e}")))?;
        if !meta.file_type().is_file() || (meta.permissions().mode() & 0o077) != 0 {
            return Err(StoreError::Invalid(
                "refusing to lock non-regular or overly permissive `state/keys/.rekey.lock`"
                    .to_owned(),
            ));
        }
        file.lock()
            .map_err(|e| StoreError::Io(format!("lock `state/keys/.rekey.lock`: {e}")))?;
        Ok(file)
    }

    #[cfg(windows)]
    fn acquire_rekey_lock(&self) -> Result<std::fs::File, StoreError> {
        let p = umbel_windows::security::child_path_in_dir(&self.dir, REKEY_LOCK_FILE)
            .map_err(|e| StoreError::Io(format!("resolve host-key rekey lock: {e}")))?;
        let file = match umbel_windows::security::create_owner_only_file(&p) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                umbel_windows::security::open_regular_secret_no_reparse(&p).map_err(|err| {
                    if matches!(
                        err.kind(),
                        std::io::ErrorKind::InvalidInput | std::io::ErrorKind::PermissionDenied
                    ) {
                        StoreError::Invalid(format!(
                            "refusing to lock `state/keys/.rekey.lock`: {err}"
                        ))
                    } else {
                        StoreError::Io(format!("open host-key rekey lock: {err}"))
                    }
                })?;
                std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&p)
                    .map_err(|err| StoreError::Io(format!("open host-key rekey lock: {err}")))?
            }
            Err(e) => return Err(StoreError::Io(format!("create host-key rekey lock: {e}"))),
        };
        umbel_windows::security::verify_regular_secret_handle(&file).map_err(|err| {
            StoreError::Invalid(format!("refusing to lock `state/keys/.rekey.lock`: {err}"))
        })?;
        file.lock()
            .map_err(|e| StoreError::Io(format!("lock `state/keys/.rekey.lock`: {e}")))?;
        Ok(file)
    }

    #[cfg(not(any(unix, windows)))]
    fn acquire_rekey_lock(&self) -> Result<std::fs::File, StoreError> {
        let p = self.path.join(REKEY_LOCK_FILE);
        if let Ok(m) = std::fs::symlink_metadata(&p)
            && (m.file_type().is_symlink() || !m.file_type().is_file())
        {
            return Err(StoreError::Invalid(
                "refusing to lock symlink or non-regular `state/keys/.rekey.lock`".to_owned(),
            ));
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&p)
            .map_err(|e| StoreError::Io(format!("open host-key rekey lock: {e}")))?;
        file.lock()
            .map_err(|e| StoreError::Io(format!("lock `state/keys/.rekey.lock`: {e}")))?;
        Ok(file)
    }
}

struct StagedEntry {
    tmp_name: String,
    target_name: String,
    report_in_rotated: bool,
    committed: bool,
}

/// Staged local host key replacements written to synced mode-`0600` temp files inside an
/// `O_NOFOLLOW`-anchored `state/keys/` directory, holding a cross-thread and cross-process lock
/// (`.rekey.lock`) from staging through keyring commit and local publication so concurrent
/// `store-rekey hostKeys=true` calls never publish mismatched `(http.token, http.token.generation)`
/// pairs. Dropping without [`Self::commit`] cleans up every temp file and leaves all live keys
/// untouched.
pub(crate) struct StagedHostKeys {
    dir: Option<KeysDir>,
    entries: Vec<StagedEntry>,
    marker_payload: Option<String>,
    _file_lock: Option<std::fs::File>,
    _state_move_guard: Option<umbel_store_embedded::state::StateMoveWriteGuard>,
    _mem_lock: std::sync::MutexGuard<'static, ()>,
}

impl Drop for StagedHostKeys {
    fn drop(&mut self) {
        if let Some(dir) = &self.dir {
            for entry in &self.entries {
                if !entry.committed {
                    let _ = dir.unlink_quiet(&entry.tmp_name);
                }
            }
        }
    }
}

/// Error returned if local host key publication or directory sync fails partway through
/// [`StagedHostKeys::commit`].
pub(crate) struct HostKeyCommitError {
    pub(crate) committed: Vec<String>,
    pub(crate) marker_failed: bool,
    pub(crate) sync_failed: bool,
    pub(crate) error: StoreError,
}

impl StagedHostKeys {
    /// Validate `state/keys/`, acquire the cross-process `.rekey.lock`, and stage fresh OS-random
    /// replacements for every existing local host key file without modifying any live key file yet.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `state`, `state/keys`, or any key file is a symlink or
    /// non-regular file; [`StoreError::Io`] on permission or I/O failure.
    pub(crate) fn stage(workspace_root: &Path) -> Result<Self, StoreError> {
        let mem_lock = HOST_KEY_ROTATE_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // If `state/` exists and a local state-move is fenced, fail closed BEFORE returning an
        // empty stage even if `state/keys/` is absent (without creating `state/` in shared mode).
        let state_dir = workspace_root.join("state");
        if umbel_store_embedded::state::state_move_fenced(&state_dir) {
            return Err(StoreError::Conflict {
                current: Some(
                    "local state is fenced by an in-progress `store-move --state`; finish or abort the move before rotating host keys"
                        .to_owned(),
                ),
            });
        }
        let Some(dir) = KeysDir::open_existing(workspace_root)? else {
            return Ok(Self {
                dir: None,
                entries: Vec::new(),
                marker_payload: None,
                _file_lock: None,
                _state_move_guard: None,
                _mem_lock: mem_lock,
            });
        };
        // Hold the shared `state/locks/state-move.lock` write guard across local key staging,
        // publication, and directory sync so `store-move --state` cannot copy or freeze local
        // host keys concurrently.
        let state_move_guard = umbel_store_embedded::state::acquire_state_write_guard(
            &state_dir, "keys",
        )
        .map_err(|err| match err {
            umbel_store::state::StateError::Timeout { .. } => StoreError::Busy,
            umbel_store::state::StateError::Conflict(msg) => {
                StoreError::Conflict { current: Some(msg) }
            }
            other => StoreError::Io(format!("cannot acquire state-move write guard: {other}")),
        })?;
        let file_lock = dir.acquire_rekey_lock()?;
        dir.sweep_stale_rekey_temps();
        let mut staged = Self {
            dir: Some(dir),
            entries: Vec::new(),
            marker_payload: None,
            _file_lock: Some(file_lock),
            _state_move_guard: Some(state_move_guard),
            _mem_lock: mem_lock,
        };

        for name in LOCAL_KEY_NAMES {
            let filename = format!("{name}.key");
            let exists = staged
                .dir
                .as_ref()
                .map(|d| d.inspect_regular_no_follow(&filename))
                .transpose()?
                .unwrap_or(false);
            if exists {
                let mut fresh = Zeroizing::new([0u8; KEY_BYTES]);
                fill_os_random(&mut *fresh)?;
                staged.stage_one(&filename, &*fresh, true)?;
            }
        }

        if let Some(d) = &staged.dir
            && d.inspect_regular_no_follow("http.token")?
        {
            // Refuse symlink or non-regular generation markers before staging anything.
            let _ = d.inspect_regular_no_follow(HTTP_TOKEN_GENERATION_FILE)?;
            let mut raw = Zeroizing::new([0u8; KEY_BYTES]);
            fill_os_random(&mut *raw)?;
            let encoded = Zeroizing::new(hex_lower(&*raw));
            staged.stage_one("http.token", encoded.as_bytes(), true)?;
            let mut gen_bytes = [0u8; 16];
            fill_os_random(&mut gen_bytes)?;
            let gen_hex = hex_lower(&gen_bytes);
            let marker =
                crate::surfaces::http::format_http_token_generation_marker(&gen_hex, &encoded);
            staged.stage_one(HTTP_TOKEN_GENERATION_FILE, marker.as_bytes(), false)?;
            staged.marker_payload = Some(marker);
        }

        Ok(staged)
    }

    fn stage_one(
        &mut self,
        filename: &str,
        bytes: &[u8],
        report_in_rotated: bool,
    ) -> Result<(), StoreError> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        let mut suffix = [0u8; 8];
        fill_os_random(&mut suffix)?;
        let tmp_name = format!(".{filename}.rekey-{}", hex_lower(&suffix));
        dir.write_temp_0600(&tmp_name, bytes)?;
        self.entries.push(StagedEntry {
            tmp_name,
            target_name: filename.to_owned(),
            report_in_rotated,
            committed: false,
        });
        Ok(())
    }

    /// Atomically publish all staged local host keys over their targets and sync `state/keys/`.
    pub(crate) fn commit(mut self) -> Result<Vec<String>, HostKeyCommitError> {
        let Some(dir) = &self.dir else {
            return Ok(Vec::new());
        };
        let mut committed = Vec::with_capacity(self.entries.len());
        for entry in &mut self.entries {
            if let Err(error) = dir.rename_over(&entry.tmp_name, &entry.target_name) {
                if entry.target_name == HTTP_TOKEN_GENERATION_FILE
                    && let Some(marker) = &self.marker_payload
                {
                    // Retry once with a fresh staged marker file so a transient rename failure
                    // after `http.token` committed does not leave a stale marker behind.
                    let mut suffix = [0u8; 8];
                    if fill_os_random(&mut suffix).is_ok() {
                        let retry_tmp =
                            format!(".{HTTP_TOKEN_GENERATION_FILE}.rekey-{}", hex_lower(&suffix));
                        if dir.write_temp_0600(&retry_tmp, marker.as_bytes()).is_ok() {
                            if dir
                                .rename_over(&retry_tmp, HTTP_TOKEN_GENERATION_FILE)
                                .is_ok()
                            {
                                let _ = dir.unlink_quiet(&entry.tmp_name);
                                entry.committed = true;
                                continue;
                            }
                            let _ = dir.unlink_quiet(&retry_tmp);
                        }
                    }
                }
                let sync_err = dir.sync_dir().err();
                let sync_failed = sync_err.is_some();
                let combined_error = match sync_err {
                    Some(se) => StoreError::Invalid(format!(
                        "{error}; additionally failed to fsync state/keys directory: {se}"
                    )),
                    None => error,
                };
                return Err(HostKeyCommitError {
                    committed,
                    marker_failed: entry.target_name == HTTP_TOKEN_GENERATION_FILE,
                    sync_failed,
                    error: combined_error,
                });
            }
            entry.committed = true;
            if entry.report_in_rotated {
                committed.push(entry.target_name.clone());
            }
        }
        if let Err(error) = dir.sync_dir() {
            return Err(HostKeyCommitError {
                committed,
                marker_failed: false,
                sync_failed: true,
                error,
            });
        }
        Ok(committed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_host_key_rotations_always_publish_a_matching_token_and_marker_pair() {
        let dir = tempfile::tempdir().unwrap();
        let keys_dir = dir.path().join("state").join("keys");
        std::fs::create_dir_all(&keys_dir).unwrap();
        let token_path = keys_dir.join("http.token");
        std::fs::write(&token_path, "1".repeat(64)).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let root = dir.path().to_path_buf();
            let b = std::sync::Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                b.wait();
                for _ in 0..3 {
                    let staged = StagedHostKeys::stage(&root).expect("stage");
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    let rotated = staged
                        .commit()
                        .unwrap_or_else(|e| panic!("commit: {}", e.error));
                    assert!(rotated.contains(&"http.token".to_owned()));
                }
            }));
        }
        for h in handles {
            h.join().expect("thread join");
        }

        let final_token = std::fs::read_to_string(&token_path).unwrap();
        let final_marker =
            std::fs::read_to_string(keys_dir.join(HTTP_TOKEN_GENERATION_FILE)).unwrap();
        let (gen_hex, tag_hex) = final_marker
            .trim()
            .split_once(':')
            .expect("marker format gen:tag");
        let expected_marker =
            crate::surfaces::http::format_http_token_generation_marker(gen_hex, final_token.trim());
        assert_eq!(
            final_marker.trim(),
            expected_marker,
            "overlapping host-key rotations must leave a cryptographically matching (http.token, http.token.generation) pair (tag={tag_hex})"
        );
    }

    #[test]
    fn re_running_host_key_rotation_recovers_from_stale_generation_marker() {
        let dir = tempfile::tempdir().unwrap();
        let ws_root = dir.path();
        crate::Workspace::init(ws_root, None).expect("init workspace");
        let keys_dir = ws_root.join("state").join("keys");
        std::fs::create_dir_all(&keys_dir).unwrap();
        let token_path = keys_dir.join("http.token");
        let marker_path = keys_dir.join(HTTP_TOKEN_GENERATION_FILE);

        // First rotation produces a valid matching `(token1, marker1)` pair.
        std::fs::write(&token_path, "1".repeat(64)).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        StagedHostKeys::stage(ws_root)
            .expect("stage 1")
            .commit()
            .unwrap_or_else(|e| panic!("commit 1: {}", e.error));
        let stale_marker = std::fs::read_to_string(&marker_path).unwrap();

        // Simulate a 2nd rotation where `http.token` replaced but `http.token.generation` kept
        // the old marker: `http.token` now disagrees with `marker1`.
        let orphan_token = "2".repeat(64);
        std::fs::write(&token_path, &orphan_token).unwrap();
        std::fs::write(&marker_path, &stale_marker).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
            std::fs::set_permissions(&marker_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }

        // Restarting HTTP server alone against the mismatched `(orphan_token, stale_marker)` pair
        // fails closed (401) even when presenting `orphan_token`.
        let rt = tokio::runtime::Runtime::new().unwrap();
        let host_before = crate::HostBuilder::open(ws_root)
            .expect("open host before recovery")
            .seal()
            .expect("seal host before recovery");
        let router_before = host_before.http_router().expect("http router");
        let status_before = rt.block_on(async {
            use axum::body::Body;
            use axum::http::{Request, StatusCode, header};
            use tower::ServiceExt as _;
            let req = Request::builder()
                .uri("/health")
                .header(header::AUTHORIZATION, format!("Bearer {orphan_token}"))
                .body(Body::empty())
                .unwrap();
            let resp = router_before.oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
            resp.status()
        });
        assert_eq!(status_before, axum::http::StatusCode::UNAUTHORIZED);

        // Recovery step: re-running `StagedHostKeys` (`store-rekey hostKeys=true`) republishes a
        // fresh matching `(http.token, http.token.generation)` pair, restoring access.
        StagedHostKeys::stage(ws_root)
            .expect("recovery stage")
            .commit()
            .unwrap_or_else(|e| panic!("recovery commit: {}", e.error));
        let recovered_token = std::fs::read_to_string(&token_path).unwrap();
        let recovered_marker = std::fs::read_to_string(&marker_path).unwrap();
        let (gen_hex, _) = recovered_marker
            .trim()
            .split_once(':')
            .expect("recovered marker format");
        assert_eq!(
            recovered_marker.trim(),
            crate::surfaces::http::format_http_token_generation_marker(
                gen_hex,
                recovered_token.trim()
            ),
            "re-running host-key rotation must restore a matching (http.token, http.token.generation) pair"
        );
        assert_ne!(recovered_token.trim(), orphan_token);

        let host_after = crate::HostBuilder::open(ws_root)
            .expect("open host after recovery")
            .seal()
            .expect("seal host after recovery");
        let router_after = host_after.http_router().expect("http router after");
        let tok_trimmed = recovered_token.trim().to_owned();
        rt.block_on(async {
            use axum::body::Body;
            use axum::http::{Request, StatusCode, header};
            use tower::ServiceExt as _;
            let req = Request::builder()
                .uri("/health")
                .header(header::AUTHORIZATION, format!("Bearer {tok_trimmed}"))
                .body(Body::empty())
                .unwrap();
            let resp = router_after.oneshot(req).await.unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::OK,
                "restarted server must accept the newly republished token after recovery"
            );
        });
    }

    #[test]
    fn two_process_rekey_lock_serializes_host_key_publication() {
        // Child-process mode: when `UMBEL_TEST_HOLD_REKEY_LOCK` is set, open & exclusively lock
        // the file, signal readiness via the marker path, hold until release file appears.
        if let Ok(lock_path) = std::env::var("UMBEL_TEST_HOLD_REKEY_LOCK") {
            let ready_path = std::env::var("UMBEL_TEST_LOCK_READY").expect("ready path");
            let release_path = std::env::var("UMBEL_TEST_LOCK_RELEASE").expect("release path");
            let file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&lock_path)
                .expect("child open lock");
            file.lock().expect("child acquire flock");
            std::fs::write(&ready_path, b"locked").expect("write ready");
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while !std::path::Path::new(&release_path).exists() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "timed out waiting for release signal"
                );
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            drop(file);
            return;
        }

        let dir = tempfile::tempdir().unwrap();
        let keys_dir = dir.path().join("state").join("keys");
        std::fs::create_dir_all(&keys_dir).unwrap();
        let token_path = keys_dir.join("http.token");
        std::fs::write(&token_path, "3".repeat(64)).unwrap();
        let lock_path = keys_dir.join(REKEY_LOCK_FILE);
        std::fs::write(&lock_path, b"").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
            std::fs::set_permissions(&lock_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let ready_path = dir.path().join("child.ready");
        let release_path = dir.path().join("child.release");

        let exe = std::env::current_exe().expect("test exe");
        let mut child = std::process::Command::new(exe)
            .args([
                "--exact",
                "backends::host_keys::tests::two_process_rekey_lock_serializes_host_key_publication",
                "--nocapture",
            ])
            .env("UMBEL_TEST_HOLD_REKEY_LOCK", &lock_path)
            .env("UMBEL_TEST_LOCK_READY", &ready_path)
            .env("UMBEL_TEST_LOCK_RELEASE", &release_path)
            .spawn()
            .expect("spawn child lock holder");

        let wait_deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !ready_path.exists() {
            assert!(
                std::time::Instant::now() < wait_deadline,
                "child did not acquire lock in time"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        // Start a rotation in a worker thread while the SECOND OS process holds `.rekey.lock`.
        let acquired = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let acq_worker = std::sync::Arc::clone(&acquired);
        let root_worker = dir.path().to_path_buf();
        let handle = std::thread::spawn(move || {
            let staged = StagedHostKeys::stage(&root_worker).expect("stage after release");
            acq_worker.store(true, std::sync::atomic::Ordering::SeqCst);
            staged
                .commit()
                .unwrap_or_else(|e| panic!("commit after release: {}", e.error));
        });

        // While the child process holds `.rekey.lock`, parent's `stage()` MUST stay blocked!
        std::thread::sleep(std::time::Duration::from_millis(120));
        assert!(
            !acquired.load(std::sync::atomic::Ordering::SeqCst),
            "StagedHostKeys::stage must wait for another OS process holding .rekey.lock"
        );

        // Release child lock -> parent proceeds and publishes a valid matching pair.
        std::fs::write(&release_path, b"go").expect("signal release");
        let status = child.wait().expect("wait child");
        assert!(status.success(), "child lock holder failed: {status}");
        handle.join().expect("parent stage/commit thread");
        assert!(acquired.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn host_key_stage_refuses_active_state_move_marker_and_lock() {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        let keys_dir = state_dir.join("keys");
        std::fs::create_dir_all(&keys_dir).unwrap();
        let marker = state_dir.join("state-move.json");
        std::fs::write(&marker, b"{}").unwrap();

        let err = match StagedHostKeys::stage(dir.path()) {
            Ok(_) => panic!("StagedHostKeys::stage must refuse when state-move.json is active"),
            Err(err) => err,
        };
        assert!(
            matches!(err, StoreError::Conflict { .. }),
            "expected Conflict on active state-move marker, got: {err:?}"
        );
        std::fs::remove_file(&marker).unwrap();

        // Hold an exclusive lock on `state/locks/state-move.lock` directly: `stage` must fail closed.
        let locks_dir = state_dir.join("locks");
        std::fs::create_dir_all(&locks_dir).unwrap();
        let lock_file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(locks_dir.join("state-move.lock"))
            .unwrap();
        lock_file.lock().unwrap();

        let lock_err = match StagedHostKeys::stage(dir.path()) {
            Ok(_) => panic!("StagedHostKeys::stage must refuse while state-move.lock is held"),
            Err(err) => err,
        };
        assert!(
            matches!(lock_err, StoreError::Conflict { .. } | StoreError::Busy),
            "expected Conflict/Busy on held state-move.lock, got: {lock_err:?}"
        );
        drop(lock_file);
    }
}
