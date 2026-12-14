//! Per-process single-mode server presence files under `state/locks/serve/` (D270, #4251).
//!
//! Each process that holds one or more [`super::SingleServeGuard`] handles for a `state_dir` keeps
//! one exclusively locked `<pid>-<random>.lock` file under `state/locks/serve/`, created via a
//! hidden `.tmp` file locked before rename so no file is ever visible under its final name while
//! unlocked. [`probe_servers`] opens existing files read-only without following symlinks and takes
//! only non-blocking shared locks, so it never touches `single-serve.lock`, never creates or
//! deletes anything, never contends with serve admission or `store-move --state`, and fails closed
//! (`ServerPresence::Unknown`) on any unexpected error.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use umbel_store::state::{StateError, StateResult};

/// Relative path under `state/` of the server presence directory.
pub const SERVE_PRESENCE_DIR_REL: &str = "locks/serve";

/// Minimum age before a starting server sweeps an abandoned `.tmp` presence file.
const STALE_TMP_AGE: Duration = Duration::from_secs(60);

/// Maximum attempts to create and rename a presence file if a concurrent sweep removes the `.tmp`.
const MAX_CREATE_RETRIES: u8 = 8;

/// Result of probing `state/locks/serve/` for running single-mode servers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerPresence {
    /// No running single-mode server was seen (including when `state/`, `state/locks/`, or
    /// `state/locks/serve/` does not exist yet).
    None,
    /// One or more single-mode server processes held active presence locks.
    Running(usize),
    /// Presence could not be determined safely (symlink, permission error, non-regular entry, or
    /// unexpected I/O/locking failure); callers in strict mode fail closed.
    Unknown(String),
}

#[cfg(feature = "testkit")]
/// Test hook invoked with no arguments (for example while a probe holds a shared lock).
pub type PresenceHook = Arc<dyn Fn() + Send + Sync>;

#[cfg(feature = "testkit")]
/// Test hook invoked with a temporary presence file path during creation.
pub type PresencePathHook = Arc<dyn Fn(&Path) + Send + Sync>;

#[cfg(feature = "testkit")]
type HookMap<T> = HashMap<PathBuf, T>;

#[cfg(feature = "testkit")]
static PROBE_SHARED_LOCK_HOOKS: OnceLock<Mutex<HookMap<PresenceHook>>> = OnceLock::new();
#[cfg(feature = "testkit")]
static BEFORE_LOCK_HOOKS: OnceLock<Mutex<HookMap<PresencePathHook>>> = OnceLock::new();
#[cfg(feature = "testkit")]
static BEFORE_RENAME_HOOKS: OnceLock<Mutex<HookMap<PresencePathHook>>> = OnceLock::new();

#[cfg(feature = "testkit")]
fn hook_key(state_dir: &Path) -> PathBuf {
    std::fs::canonicalize(state_dir).unwrap_or_else(|_| state_dir.to_path_buf())
}

/// Install or clear a test hook called while [`probe_servers`] holds a shared lock on a stale
/// presence file under `state_dir`.
#[cfg(feature = "testkit")]
pub fn set_probe_shared_lock_hook(state_dir: &Path, hook: Option<PresenceHook>) {
    let key = hook_key(state_dir);
    let mut map = PROBE_SHARED_LOCK_HOOKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match hook {
        Some(h) => {
            map.insert(key, h);
        }
        None => {
            map.remove(&key);
        }
    }
}

/// Install or clear a test hook called immediately after creating a `.tmp` presence file under
/// `state_dir` and before taking its exclusive lock.
#[cfg(feature = "testkit")]
pub fn set_presence_before_lock_hook(state_dir: &Path, hook: Option<PresencePathHook>) {
    let key = hook_key(state_dir);
    let mut map = BEFORE_LOCK_HOOKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match hook {
        Some(h) => {
            map.insert(key, h);
        }
        None => {
            map.remove(&key);
        }
    }
}

/// Install or clear a test hook called immediately after locking a `.tmp` presence file under
/// `state_dir` and before renaming it to `.lock`.
#[cfg(feature = "testkit")]
pub fn set_presence_before_rename_hook(state_dir: &Path, hook: Option<PresencePathHook>) {
    let key = hook_key(state_dir);
    let mut map = BEFORE_RENAME_HOOKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    match hook {
        Some(h) => {
            map.insert(key, h);
        }
        None => {
            map.remove(&key);
        }
    }
}

#[cfg(feature = "testkit")]
fn run_probe_shared_lock_hook(state_dir: &Path) {
    let key = hook_key(state_dir);
    let hook = PROBE_SHARED_LOCK_HOOKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&key)
        .cloned();
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(feature = "testkit")]
fn run_before_lock_hook(state_dir: &Path, path: &Path) {
    let key = hook_key(state_dir);
    let hook = BEFORE_LOCK_HOOKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&key)
        .cloned();
    if let Some(hook) = hook {
        hook(path);
    }
}

#[cfg(feature = "testkit")]
fn run_before_rename_hook(state_dir: &Path, path: &Path) {
    let key = hook_key(state_dir);
    let hook = BEFORE_RENAME_HOOKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&key)
        .cloned();
    if let Some(hook) = hook {
        hook(path);
    }
}

/// Sweep stale `.lock` and aged `.tmp` entries under `state_dir/locks/serve/` using `min_tmp_age`
/// as the `.tmp` age threshold.
#[cfg(any(test, feature = "testkit"))]
pub fn sweep_stale_presence_files_with_tmp_age(state_dir: &Path, min_tmp_age: Duration) {
    sweep_with_tmp_age(state_dir, min_tmp_age);
}

struct Slot {
    count: usize,
    active: Option<ActivePresence>,
}

type RegistryMap = HashMap<PathBuf, Arc<Mutex<Slot>>>;

fn registry() -> &'static Mutex<RegistryMap> {
    static REGISTRY: OnceLock<Mutex<RegistryMap>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Reference-counted token held by each [`super::SingleServeGuard`] for one `state_dir`.
pub(super) struct PresenceToken {
    key: PathBuf,
    slot: Arc<Mutex<Slot>>,
}

impl Drop for PresenceToken {
    fn drop(&mut self) {
        let taken = {
            let mut slot = self
                .slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            slot.count = slot.count.saturating_sub(1);
            if slot.count == 0 {
                // Keep `self.key` in `REGISTRY` and hold `self.slot`'s lock across unlinking and
                // unlocking the outgoing presence file so a concurrent `acquire_presence` on the
                // same key blocks on this slot instead of inserting a fresh slot and creating a
                // second presence file while the first is still closing.
                let taken = slot.active.take();
                drop(taken);
                true
            } else {
                false
            }
        };
        if taken {
            // Re-acquire in strict `map -> slot` order to prune the idle slot without racing a
            // concurrent `acquire_presence` that already cloned `self.slot`.
            let mut map = registry()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let slot = self
                .slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if slot.count == 0
                && map
                    .get(&self.key)
                    .is_some_and(|entry| Arc::ptr_eq(entry, &self.slot))
                && Arc::strong_count(&self.slot) == 2
            {
                map.remove(&self.key);
            }
        }
    }
}

/// Register one live single-mode server guard for `state_dir`.
///
/// The first live guard in this process creates one presence file and sweeps stale files; further
/// guards for the same directory only increment the counter.
pub(super) fn acquire_presence(state_dir: &Path) -> StateResult<PresenceToken> {
    let key = std::fs::canonicalize(state_dir).unwrap_or_else(|_| state_dir.to_path_buf());
    let slot_arc = {
        let mut map = registry()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Arc::clone(map.entry(key.clone()).or_insert_with(|| {
            Arc::new(Mutex::new(Slot {
                count: 0,
                active: None,
            }))
        }))
    };

    let created_new = {
        let mut slot = slot_arc
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if slot.count > 0 {
            slot.count += 1;
            false
        } else {
            // Pass the original `state_dir` (not canonicalized `key`) so `ensure_serve_dir` still
            // rejects a symlinked `state_dir` via `O_NOFOLLOW` / `FILE_FLAG_OPEN_REPARSE_POINT`.
            let active = ActivePresence::create(state_dir)?;
            slot.active = Some(active);
            slot.count = 1;
            true
        }
    };

    if created_new {
        // Only a starting server sweeps, after its own presence file is in place.
        sweep_with_tmp_age(state_dir, STALE_TMP_AGE);
    }

    Ok(PresenceToken {
        key,
        slot: slot_arc,
    })
}

fn random_hex_suffix() -> StateResult<String> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes)
        .map_err(|err| failed(format!("generate presence suffix: {err}")))?;
    let mut out = String::with_capacity(16);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(out)
}

fn failed(message: String) -> StateError {
    StateError::Failed {
        store: "single-serve",
        message,
    }
}

/// Probe `state_dir/locks/serve/` for running single-mode servers without creating or removing
/// anything and without touching `single-serve.lock`.
#[must_use]
pub fn probe_servers(state_dir: &Path) -> ServerPresence {
    platform::probe_servers(state_dir)
}

fn sweep_with_tmp_age(state_dir: &Path, min_tmp_age: Duration) {
    platform::sweep_with_tmp_age(state_dir, min_tmp_age);
}

struct ActivePresence {
    inner: platform::ActivePresenceInner,
}

impl ActivePresence {
    fn create(state_dir: &Path) -> StateResult<Self> {
        platform::create_presence(state_dir).map(|inner| Self { inner })
    }
}

impl Drop for ActivePresence {
    fn drop(&mut self) {
        self.inner.clean_exit();
    }
}

#[cfg(unix)]
mod platform {
    use std::ffi::OsStr;
    use std::fs::{File, TryLockError};
    use std::os::fd::OwnedFd;
    use std::os::unix::ffi::OsStrExt as _;
    use std::path::Path;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use rustix::fs::{
        AtFlags, CWD, Dir, FileType, Mode, OFlags, fstat, mkdirat, openat, renameat, statat,
        unlinkat,
    };
    use rustix::io::Errno;
    use umbel_store::state::StateResult;

    use super::{MAX_CREATE_RETRIES, ServerPresence, failed, random_hex_suffix};

    pub(super) struct ActivePresenceInner {
        serve_fd: OwnedFd,
        final_name: String,
        file: File,
    }

    impl ActivePresenceInner {
        pub(super) fn clean_exit(&mut self) {
            // Unlink while holding the exclusive lock (verifying inode identity first), then
            // unlock before closing (matching `lock_guards.rs`).
            if let (Ok(locked_stat), Ok(entry_stat)) = (
                fstat(&self.file),
                statat(&self.serve_fd, &self.final_name, AtFlags::SYMLINK_NOFOLLOW),
            ) && locked_stat.st_dev == entry_stat.st_dev
                && locked_stat.st_ino == entry_stat.st_ino
            {
                let _ = unlinkat(&self.serve_fd, &self.final_name, AtFlags::empty());
            }
            let _ = self.file.unlock();
        }
    }

    fn dir_flags() -> OFlags {
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
    }

    fn open_subdir_create(
        parent: &OwnedFd,
        name: &str,
        display_path: &str,
    ) -> StateResult<OwnedFd> {
        match openat(parent, name, dir_flags(), Mode::empty()) {
            Ok(fd) => Ok(fd),
            Err(Errno::NOENT) => {
                match mkdirat(parent, name, Mode::from_bits_truncate(0o700)) {
                    Ok(()) | Err(Errno::EXIST) => {}
                    Err(other) => {
                        return Err(failed(format!("create {display_path}: {other}")));
                    }
                }
                openat(parent, name, dir_flags(), Mode::empty()).map_err(|err| match err {
                    Errno::LOOP | Errno::NOTDIR => failed(format!(
                        "refusing to use symlink or non-directory `{display_path}`"
                    )),
                    other => failed(format!("open {display_path}: {other}")),
                })
            }
            Err(Errno::LOOP | Errno::NOTDIR) => Err(failed(format!(
                "refusing to use symlink or non-directory `{display_path}`"
            ))),
            Err(other) => Err(failed(format!("open {display_path}: {other}"))),
        }
    }

    fn ensure_serve_dir(state_dir: &Path) -> StateResult<OwnedFd> {
        let state_fd = match openat(CWD, state_dir, dir_flags(), Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => {
                std::fs::create_dir_all(state_dir)
                    .map_err(|e| failed(format!("create {}: {e}", state_dir.display())))?;
                openat(CWD, state_dir, dir_flags(), Mode::empty()).map_err(|err| match err {
                    Errno::LOOP | Errno::NOTDIR => failed(format!(
                        "refusing to use symlink or non-directory `{}`",
                        state_dir.display()
                    )),
                    other => failed(format!("open {}: {other}", state_dir.display())),
                })?
            }
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(failed(format!(
                    "refusing to use symlink or non-directory `{}`",
                    state_dir.display()
                )));
            }
            Err(other) => {
                return Err(failed(format!("open {}: {other}", state_dir.display())));
            }
        };
        let locks_fd = open_subdir_create(
            &state_fd,
            "locks",
            &format!("{}/locks", state_dir.display()),
        )?;
        open_subdir_create(
            &locks_fd,
            "serve",
            &format!("{}/locks/serve", state_dir.display()),
        )
    }

    fn open_serve_dir_readonly(state_dir: &Path) -> Result<Option<OwnedFd>, String> {
        let state_fd = match openat(CWD, state_dir, dir_flags(), Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(other) => return Err(format!("state: {other}")),
        };
        let locks_fd = match openat(&state_fd, "locks", dir_flags(), Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(other) => return Err(format!("state/locks: {other}")),
        };
        match openat(&locks_fd, "serve", dir_flags(), Mode::empty()) {
            Ok(fd) => Ok(Some(fd)),
            Err(Errno::NOENT) => Ok(None),
            Err(other) => Err(format!("state/locks/serve: {other}")),
        }
    }

    pub(super) fn create_presence(state_dir: &Path) -> StateResult<ActivePresenceInner> {
        let serve_fd = ensure_serve_dir(state_dir)?;
        let pid = std::process::id();
        for _ in 0..MAX_CREATE_RETRIES {
            let suffix = random_hex_suffix()?;
            let tmp_name = format!(".{pid}-{suffix}.tmp");
            let final_name = format!("{pid}-{suffix}.lock");
            let fd = match openat(
                &serve_fd,
                &tmp_name,
                OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::from_bits_truncate(0o600),
            ) {
                Ok(fd) => fd,
                Err(Errno::EXIST) => continue,
                Err(other) => {
                    return Err(failed(format!(
                        "create {}/locks/serve/{tmp_name}: {other}",
                        state_dir.display()
                    )));
                }
            };
            let file = File::from(fd);

            #[cfg(feature = "testkit")]
            {
                let tmp_path = state_dir.join("locks").join("serve").join(&tmp_name);
                super::run_before_lock_hook(state_dir, &tmp_path);
            }

            if let Err(err) = file.try_lock() {
                drop(file);
                let _ = unlinkat(&serve_fd, &tmp_name, AtFlags::empty());
                if matches!(err, TryLockError::WouldBlock) {
                    continue;
                }
                return Err(failed(format!(
                    "lock {}/locks/serve/{tmp_name}: {err}",
                    state_dir.display()
                )));
            }

            #[cfg(feature = "testkit")]
            {
                let tmp_path = state_dir.join("locks").join("serve").join(&tmp_name);
                super::run_before_rename_hook(state_dir, &tmp_path);
            }

            // Verify our locked fd still matches the tmp name before renaming, or catch ENOENT
            // from renameat if a sweep removed the temporary name before we locked it.
            let still_same = fstat(&file)
                .ok()
                .zip(statat(&serve_fd, &tmp_name, AtFlags::SYMLINK_NOFOLLOW).ok())
                .is_some_and(|(a, b)| a.st_dev == b.st_dev && a.st_ino == b.st_ino);
            if !still_same {
                let _ = file.unlock();
                drop(file);
                continue;
            }

            match renameat(&serve_fd, &tmp_name, &serve_fd, &final_name) {
                Ok(()) => {
                    return Ok(ActivePresenceInner {
                        serve_fd,
                        final_name,
                        file,
                    });
                }
                Err(Errno::NOENT) => {
                    // A sweep removed the temporary name before rename; retry with a new name.
                    let _ = file.unlock();
                    drop(file);
                    continue;
                }
                Err(other) => {
                    let _ = unlinkat(&serve_fd, &tmp_name, AtFlags::empty());
                    let _ = file.unlock();
                    drop(file);
                    return Err(failed(format!(
                        "rename {}/locks/serve/{tmp_name} to {final_name}: {other}",
                        state_dir.display()
                    )));
                }
            }
        }
        Err(failed(format!(
            "failed to create presence file in {}/locks/serve after {MAX_CREATE_RETRIES} attempts",
            state_dir.display()
        )))
    }

    pub(super) fn sweep_with_tmp_age(state_dir: &Path, min_tmp_age: Duration) {
        let Ok(Some(serve_fd)) = open_serve_dir_readonly(state_dir) else {
            return;
        };
        let Ok(dir) = Dir::read_from(&serve_fd) else {
            return;
        };
        let now = SystemTime::now();
        for entry in dir {
            let Ok(entry) = entry else {
                continue;
            };
            let raw_name = entry.file_name().to_bytes();
            if raw_name == b"." || raw_name == b".." {
                continue;
            }
            let is_tmp = raw_name.starts_with(b".") && raw_name.ends_with(b".tmp");
            let is_lock = !raw_name.starts_with(b".") && raw_name.ends_with(b".lock");
            if !is_tmp && !is_lock {
                continue;
            }
            let name_os = OsStr::from_bytes(raw_name);
            let Ok(fd) = openat(
                &serve_fd,
                name_os,
                OFlags::RDWR | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            ) else {
                continue;
            };
            let file = File::from(fd);
            let Ok(fd_stat) = fstat(&file) else {
                continue;
            };
            if FileType::from_raw_mode(fd_stat.st_mode) != FileType::RegularFile {
                continue;
            }
            if is_tmp {
                let mtime_secs = u64::try_from(fd_stat.st_mtime).unwrap_or(0);
                let mtime_nanos = u32::try_from(fd_stat.st_mtime_nsec).unwrap_or(0);
                let mtime = UNIX_EPOCH + Duration::new(mtime_secs, mtime_nanos);
                let age = now.duration_since(mtime).unwrap_or(Duration::ZERO);
                if age < min_tmp_age {
                    continue;
                }
            }
            if file.try_lock().is_err() {
                continue;
            }
            if let Ok(path_stat) = statat(&serve_fd, name_os, AtFlags::SYMLINK_NOFOLLOW)
                && path_stat.st_dev == fd_stat.st_dev
                && path_stat.st_ino == fd_stat.st_ino
            {
                let _ = unlinkat(&serve_fd, name_os, AtFlags::empty());
            }
            let _ = file.unlock();
        }
    }

    pub(super) fn probe_servers(state_dir: &Path) -> ServerPresence {
        let serve_fd = match open_serve_dir_readonly(state_dir) {
            Ok(Some(fd)) => fd,
            Ok(None) => return ServerPresence::None,
            Err(reason) => return ServerPresence::Unknown(reason),
        };
        let dir = match Dir::read_from(&serve_fd) {
            Ok(dir) => dir,
            Err(err) => return ServerPresence::Unknown(format!("state/locks/serve: {err}")),
        };
        let mut running = 0usize;
        for entry in dir {
            let entry = match entry {
                Ok(entry) => entry,
                Err(err) => {
                    return ServerPresence::Unknown(format!("state/locks/serve: {err}"));
                }
            };
            let raw_name = entry.file_name().to_bytes();
            if raw_name.starts_with(b".") {
                continue;
            }
            let name_os = OsStr::from_bytes(raw_name);
            let display = String::from_utf8_lossy(raw_name);
            let fd = match openat(
                &serve_fd,
                name_os,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            ) {
                Ok(fd) => fd,
                Err(Errno::NOENT) => continue,
                Err(err) => {
                    return ServerPresence::Unknown(format!("state/locks/serve/{display}: {err}"));
                }
            };
            let file = File::from(fd);
            let stat = match fstat(&file) {
                Ok(stat) => stat,
                Err(err) => {
                    return ServerPresence::Unknown(format!("state/locks/serve/{display}: {err}"));
                }
            };
            if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
                return ServerPresence::Unknown(format!(
                    "state/locks/serve/{display}: not a regular file"
                ));
            }
            match file.try_lock_shared() {
                Ok(()) => {
                    #[cfg(feature = "testkit")]
                    super::run_probe_shared_lock_hook(state_dir);
                    let _ = file.unlock();
                }
                Err(TryLockError::WouldBlock) => {
                    running += 1;
                }
                Err(TryLockError::Error(err)) => {
                    return ServerPresence::Unknown(format!("state/locks/serve/{display}: {err}"));
                }
            }
        }
        if running > 0 {
            ServerPresence::Running(running)
        } else {
            ServerPresence::None
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, SystemTime};

    use umbel_store::state::StateResult;

    use super::{MAX_CREATE_RETRIES, ServerPresence, failed, random_hex_suffix};

    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const DELETE_ACCESS: u32 = 0x0001_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const ERROR_ACCESS_DENIED: i32 = 5;
    const WINDOWS_PROBE_MAX_RETRIES: u8 = 3;
    const WINDOWS_PROBE_RETRY_DELAY: Duration = Duration::from_millis(50);

    pub(super) struct ActivePresenceInner {
        file: File,
    }

    impl ActivePresenceInner {
        pub(super) fn clean_exit(&mut self) {
            // Release the lock first, then delete with POSIX semantics (falling back to ordinary
            // handle-bound delete), then close when `file` drops.
            let _ = umbel_windows::lock::unlock_presence(&self.file);
            let _ = umbel_windows::delete::delete_by_handle_posix(&self.file);
        }
    }

    fn open_dir_no_reparse_readonly(dir: &Path) -> io::Result<File> {
        let handle = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(dir)?;
        let meta = handle.metadata()?;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || !meta.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "symlink/reparse point or non-directory",
            ));
        }
        Ok(handle)
    }

    fn ensure_dir_no_reparse(dir: &Path) -> StateResult<File> {
        match open_dir_no_reparse_readonly(dir) {
            Ok(h) => Ok(h),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                std::fs::create_dir_all(dir)
                    .map_err(|e| failed(format!("create {}: {e}", dir.display())))?;
                open_dir_no_reparse_readonly(dir)
                    .map_err(|e| failed(format!("open {}: {e}", dir.display())))
            }
            Err(err) => Err(failed(format!("open {}: {err}", dir.display()))),
        }
    }

    fn open_serve_dir_readonly(state_dir: &Path) -> Result<Option<(PathBuf, File)>, String> {
        let _state = match open_dir_no_reparse_readonly(state_dir) {
            Ok(h) => h,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(format!("state: {err}")),
        };
        let locks_dir = state_dir.join("locks");
        let _locks = match open_dir_no_reparse_readonly(&locks_dir) {
            Ok(h) => h,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(format!("state/locks: {err}")),
        };
        let serve_dir = locks_dir.join("serve");
        match open_dir_no_reparse_readonly(&serve_dir) {
            Ok(h) => Ok(Some((serve_dir, h))),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(format!("state/locks/serve: {err}")),
        }
    }

    pub(super) fn create_presence(state_dir: &Path) -> StateResult<ActivePresenceInner> {
        let _state = ensure_dir_no_reparse(state_dir)?;
        let locks_dir = state_dir.join("locks");
        let _locks = ensure_dir_no_reparse(&locks_dir)?;
        let serve_dir = locks_dir.join("serve");
        let _serve = ensure_dir_no_reparse(&serve_dir)?;

        let pid = std::process::id();
        for _ in 0..MAX_CREATE_RETRIES {
            let suffix = random_hex_suffix()?;
            let tmp_path = serve_dir.join(format!(".{pid}-{suffix}.tmp"));
            let final_path = serve_dir.join(format!("{pid}-{suffix}.lock"));
            let file = match OpenOptions::new()
                .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE_ACCESS)
                .create_new(true)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                .open(&tmp_path)
            {
                Ok(file) => file,
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    return Err(failed(format!("create {}: {err}", tmp_path.display())));
                }
            };

            #[cfg(feature = "testkit")]
            super::run_before_lock_hook(state_dir, &tmp_path);

            match umbel_windows::lock::try_lock_presence_exclusive(&file) {
                Ok(true) => {}
                Ok(false) => {
                    let _ = umbel_windows::delete::delete_by_handle_posix(&file);
                    drop(file);
                    continue;
                }
                Err(err) => {
                    let _ = umbel_windows::delete::delete_by_handle_posix(&file);
                    drop(file);
                    return Err(failed(format!("lock {}: {err}", tmp_path.display())));
                }
            }

            #[cfg(feature = "testkit")]
            super::run_before_rename_hook(state_dir, &tmp_path);

            match std::fs::rename(&tmp_path, &final_path) {
                Ok(()) => return Ok(ActivePresenceInner { file }),
                Err(err)
                    if matches!(
                        err.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                    ) =>
                {
                    // Swept before lock (`NotFound` with POSIX delete, or `PermissionDenied` when
                    // delete-pending on a non-POSIX-delete volume): release and retry with a fresh
                    // temporary name.
                    let _ = umbel_windows::lock::unlock_presence(&file);
                    drop(file);
                    continue;
                }
                Err(err) => {
                    let _ = umbel_windows::lock::unlock_presence(&file);
                    let _ = umbel_windows::delete::delete_by_handle_posix(&file);
                    drop(file);
                    return Err(failed(format!(
                        "rename {} to {}: {err}",
                        tmp_path.display(),
                        final_path.display()
                    )));
                }
            }
        }
        Err(failed(format!(
            "failed to create presence file in {} after {MAX_CREATE_RETRIES} attempts",
            serve_dir.display()
        )))
    }

    pub(super) fn sweep_with_tmp_age(state_dir: &Path, min_tmp_age: Duration) {
        let Ok(Some((serve_dir, _pin))) = open_serve_dir_readonly(state_dir) else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&serve_dir) else {
            return;
        };
        let now = SystemTime::now();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            let is_tmp = name_str.starts_with('.') && name_str.ends_with(".tmp");
            let is_lock = !name_str.starts_with('.') && name_str.ends_with(".lock");
            if !is_tmp && !is_lock {
                continue;
            }
            let path = entry.path();
            let Ok(file) = OpenOptions::new()
                .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE_ACCESS)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                .open(&path)
            else {
                continue;
            };
            let Ok(meta) = file.metadata() else {
                continue;
            };
            if !meta.is_file() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                continue;
            }
            if is_tmp {
                let age = meta
                    .modified()
                    .ok()
                    .and_then(|mtime| now.duration_since(mtime).ok())
                    .unwrap_or(Duration::ZERO);
                if age < min_tmp_age {
                    continue;
                }
            }
            if !matches!(
                umbel_windows::lock::try_lock_presence_exclusive(&file),
                Ok(true)
            ) {
                continue;
            }
            // Mark for deletion while still holding the exclusive lock so no racing server can
            // acquire and rename this handle's file between unlock and delete (D270 section 3.4).
            let _ = umbel_windows::delete::delete_by_handle_posix(&file);
            let _ = umbel_windows::lock::unlock_presence(&file);
        }
    }

    pub(super) fn probe_servers(state_dir: &Path) -> ServerPresence {
        'attempt: for attempt in 0..=WINDOWS_PROBE_MAX_RETRIES {
            let (serve_dir, _pin) = match open_serve_dir_readonly(state_dir) {
                Ok(Some(pair)) => pair,
                Ok(None) => return ServerPresence::None,
                Err(reason) => return ServerPresence::Unknown(reason),
            };
            let entries = match std::fs::read_dir(&serve_dir) {
                Ok(entries) => entries,
                Err(err) if err.kind() == io::ErrorKind::NotFound => return ServerPresence::None,
                Err(err) => return ServerPresence::Unknown(format!("state/locks/serve: {err}")),
            };
            let mut running = 0usize;
            for entry in entries {
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(err) => {
                        return ServerPresence::Unknown(format!("state/locks/serve: {err}"));
                    }
                };
                let name = entry.file_name();
                let display = name.to_string_lossy();
                if display.starts_with('.') {
                    continue;
                }
                let path = entry.path();
                let file = match OpenOptions::new()
                    .read(true)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                    .open(&path)
                {
                    Ok(file) => file,
                    Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                    Err(err) if err.raw_os_error() == Some(ERROR_ACCESS_DENIED) => {
                        if attempt < WINDOWS_PROBE_MAX_RETRIES {
                            std::thread::sleep(WINDOWS_PROBE_RETRY_DELAY);
                            continue 'attempt;
                        }
                        return ServerPresence::Unknown(format!(
                            "state/locks/serve/{display}: {err}"
                        ));
                    }
                    Err(err) => {
                        return ServerPresence::Unknown(format!(
                            "state/locks/serve/{display}: {err}"
                        ));
                    }
                };
                let meta = match file.metadata() {
                    Ok(meta) => meta,
                    Err(err) => {
                        return ServerPresence::Unknown(format!(
                            "state/locks/serve/{display}: {err}"
                        ));
                    }
                };
                if !meta.is_file() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                    return ServerPresence::Unknown(format!(
                        "state/locks/serve/{display}: not a regular file"
                    ));
                }
                match umbel_windows::lock::try_lock_presence_shared(&file) {
                    Ok(true) => {
                        #[cfg(feature = "testkit")]
                        super::run_probe_shared_lock_hook(state_dir);
                        let _ = umbel_windows::lock::unlock_presence(&file);
                    }
                    Ok(false) => {
                        running += 1;
                    }
                    Err(err) => {
                        return ServerPresence::Unknown(format!(
                            "state/locks/serve/{display}: {err}"
                        ));
                    }
                }
            }
            return if running > 0 {
                ServerPresence::Running(running)
            } else {
                ServerPresence::None
            };
        }
        ServerPresence::Unknown("state/locks/serve: access denied".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use super::*;
    use crate::state::{acquire_single_serve_guard, try_lock_no_single_serve};

    fn list_serve_entries(state_dir: &Path) -> Vec<String> {
        let serve_dir = state_dir.join("locks/serve");
        let Ok(rd) = fs::read_dir(&serve_dir) else {
            return Vec::new();
        };
        let mut names: Vec<String> = rd
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn test_5_many_guards_share_one_file_and_stale_lock_is_none_and_swept() {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");

        // Stale `.lock` file counts as `none`.
        let serve_dir = state_dir.join("locks/serve");
        fs::create_dir_all(&serve_dir).unwrap();
        let stale = serve_dir.join("999999-deadbeef.lock");
        fs::write(&stale, b"").unwrap();
        assert_eq!(probe_servers(&state_dir), ServerPresence::None);

        // Many guards in one process make one file, sweep the stale one, and report count = 1.
        let g1 = acquire_single_serve_guard(&state_dir).unwrap();
        let g2 = acquire_single_serve_guard(&state_dir).unwrap();
        let g3 = acquire_single_serve_guard(&state_dir).unwrap();
        assert!(!stale.exists(), "starting server must sweep stale .lock");
        let entries = list_serve_entries(&state_dir);
        assert_eq!(entries.len(), 1, "expected 1 presence file: {entries:?}");
        assert_eq!(probe_servers(&state_dir), ServerPresence::Running(1));

        // Dropping g1 and g2 keeps the presence file alive.
        drop(g1);
        drop(g2);
        assert_eq!(probe_servers(&state_dir), ServerPresence::Running(1));
        assert_eq!(list_serve_entries(&state_dir).len(), 1);

        // Dropping the last guard removes the file cleanly.
        drop(g3);
        assert_eq!(probe_servers(&state_dir), ServerPresence::None);
        assert!(list_serve_entries(&state_dir).is_empty());

        // `try_lock_no_single_serve` registers no presence file.
        let exclusive = try_lock_no_single_serve(&state_dir).unwrap();
        assert_eq!(probe_servers(&state_dir), ServerPresence::None);
        assert!(list_serve_entries(&state_dir).is_empty());
        drop(exclusive);
    }

    #[test]
    fn test_5_sweep_racing_server_start_never_leaves_unlinked_lock() {
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        fs::create_dir_all(state_dir.join("locks/serve")).unwrap();

        // Phase A: sweep runs between create and lock (with min_tmp_age = 0), removing the `.tmp`;
        // server must detect it and retry cleanly, ending with a live linked `.lock` file.
        for _ in 0..25 {
            let swept_once = Arc::new(AtomicBool::new(false));
            let state_clone = state_dir.clone();
            let swept_flag = Arc::clone(&swept_once);
            set_presence_before_lock_hook(
                &state_dir,
                Some(Arc::new(move |_tmp_path| {
                    if !swept_flag.swap(true, Ordering::SeqCst) {
                        sweep_stale_presence_files_with_tmp_age(&state_clone, Duration::ZERO);
                    }
                })),
            );
            let guard = acquire_single_serve_guard(&state_dir).unwrap();
            set_presence_before_lock_hook(&state_dir, None);

            assert!(swept_once.load(Ordering::SeqCst));
            let entries = list_serve_entries(&state_dir);
            assert_eq!(entries.len(), 1, "expected 1 linked lock file: {entries:?}");
            assert_eq!(probe_servers(&state_dir), ServerPresence::Running(1));
            drop(guard);
            assert_eq!(probe_servers(&state_dir), ServerPresence::None);
        }

        // Phase B: sweep runs between lock and rename (with min_tmp_age = 0); locked `.tmp` must
        // not be unlinked by sweep, and rename must succeed with a live linked `.lock`.
        for _ in 0..25 {
            let state_clone = state_dir.clone();
            set_presence_before_rename_hook(
                &state_dir,
                Some(Arc::new(move |_tmp_path| {
                    sweep_stale_presence_files_with_tmp_age(&state_clone, Duration::ZERO);
                })),
            );
            let guard = acquire_single_serve_guard(&state_dir).unwrap();
            set_presence_before_rename_hook(&state_dir, None);

            let entries = list_serve_entries(&state_dir);
            assert_eq!(entries.len(), 1, "expected 1 linked lock file: {entries:?}");
            assert_eq!(probe_servers(&state_dir), ServerPresence::Running(1));
            drop(guard);
            assert_eq!(probe_servers(&state_dir), ServerPresence::None);
        }
    }

    #[test]
    fn test_6_missing_dirs_give_none_and_bad_entries_fail_closed_to_unknown() {
        // Missing `state/`
        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        assert_eq!(probe_servers(&state_dir), ServerPresence::None);

        // Missing `state/locks/`
        fs::create_dir_all(&state_dir).unwrap();
        assert_eq!(probe_servers(&state_dir), ServerPresence::None);

        // Missing `state/locks/serve/`
        fs::create_dir_all(state_dir.join("locks")).unwrap();
        assert_eq!(probe_servers(&state_dir), ServerPresence::None);

        // Empty `state/locks/serve/`
        let serve_dir = state_dir.join("locks/serve");
        fs::create_dir_all(&serve_dir).unwrap();
        assert_eq!(probe_servers(&state_dir), ServerPresence::None);

        // Directory entry inside `serve/` -> unknown
        let sub = serve_dir.join("nested-dir");
        fs::create_dir(&sub).unwrap();
        assert!(
            matches!(probe_servers(&state_dir), ServerPresence::Unknown(_)),
            "directory entry in serve/ must report unknown"
        );
        fs::remove_dir(&sub).unwrap();
        assert_eq!(probe_servers(&state_dir), ServerPresence::None);
    }

    #[cfg(unix)]
    #[test]
    fn test_6_unix_symlinks_fifo_and_unreadable_entry_fail_closed_to_unknown() {
        use std::os::unix::fs::{PermissionsExt as _, symlink};

        // 1. Symlink in `serve/`
        {
            let dir = tempfile::tempdir().unwrap();
            let state_dir = dir.path().join("state");
            let serve_dir = state_dir.join("locks/serve");
            fs::create_dir_all(&serve_dir).unwrap();
            let outside = dir.path().join("outside.lock");
            fs::write(&outside, b"").unwrap();
            symlink(&outside, serve_dir.join("1-link.lock")).unwrap();
            assert!(matches!(
                probe_servers(&state_dir),
                ServerPresence::Unknown(_)
            ));
        }

        // 2. Symlink in place of `serve/`
        {
            let dir = tempfile::tempdir().unwrap();
            let state_dir = dir.path().join("state");
            let locks_dir = state_dir.join("locks");
            fs::create_dir_all(&locks_dir).unwrap();
            let outside = dir.path().join("outside-serve");
            fs::create_dir(&outside).unwrap();
            symlink(&outside, locks_dir.join("serve")).unwrap();
            assert!(matches!(
                probe_servers(&state_dir),
                ServerPresence::Unknown(_)
            ));
        }

        // 3. Symlink in place of `locks/`
        {
            let dir = tempfile::tempdir().unwrap();
            let state_dir = dir.path().join("state");
            fs::create_dir_all(&state_dir).unwrap();
            let outside = dir.path().join("outside-locks");
            fs::create_dir(&outside).unwrap();
            symlink(&outside, state_dir.join("locks")).unwrap();
            assert!(matches!(
                probe_servers(&state_dir),
                ServerPresence::Unknown(_)
            ));
        }

        // 4. FIFO inside `serve/` must not hang and must report `unknown`
        {
            let dir = tempfile::tempdir().unwrap();
            let state_dir = dir.path().join("state");
            let serve_dir = state_dir.join("locks/serve");
            fs::create_dir_all(&serve_dir).unwrap();
            let fifo = serve_dir.join("pipe.lock");
            let status = std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .expect("run mkfifo");
            assert!(status.success(), "mkfifo failed");
            assert!(matches!(
                probe_servers(&state_dir),
                ServerPresence::Unknown(_)
            ));
        }

        // 5. Unreadable file (mode 000) -> unknown (skip when running as root since root ignores 000)
        {
            let dir = tempfile::tempdir().unwrap();
            let state_dir = dir.path().join("state");
            let serve_dir = state_dir.join("locks/serve");
            fs::create_dir_all(&serve_dir).unwrap();
            let blocked = serve_dir.join("2-denied.lock");
            fs::write(&blocked, b"").unwrap();
            fs::set_permissions(&blocked, fs::Permissions::from_mode(0o000)).unwrap();
            // Detect root capability: if File::open succeeds on a 000 file, we're root/CAP_DAC_OVERRIDE.
            let can_open_as_root = fs::File::open(&blocked).is_ok();
            if can_open_as_root {
                eprintln!(
                    "SKIP state::presence::test_6_fail_closed_unix_cases (mode-000 entry): running as root/CAP_DAC_OVERRIDE"
                );
            } else {
                assert!(matches!(
                    probe_servers(&state_dir),
                    ServerPresence::Unknown(_)
                ));
            }
            let _ = fs::set_permissions(&blocked, fs::Permissions::from_mode(0o600));
        }
    }

    #[cfg(windows)]
    #[test]
    fn test_6_windows_clean_exit_during_probe_returns_none_after_retry() {
        use std::fs::OpenOptions;
        use std::os::windows::fs::OpenOptionsExt;
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Duration;

        const DELETE_ACCESS: u32 = 0x0001_0000;
        const GENERIC_READ: u32 = 0x8000_0000;
        const GENERIC_WRITE: u32 = 0x4000_0000;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const FILE_SHARE_WRITE: u32 = 0x0000_0002;
        const FILE_SHARE_DELETE: u32 = 0x0000_0004;

        // 1. Deterministically exercise the `ERROR_ACCESS_DENIED` retry path: hold a handle
        //    marked delete-pending with ordinary `delete_by_handle` (so the entry stays visible
        //    and returns `ERROR_ACCESS_DENIED` to `probe_servers` until closed), and drop that
        //    handle ~30ms later while `probe_servers` retries and returns `None`.
        {
            let dir = tempfile::tempdir().unwrap();
            let state_dir = dir.path().join("state");
            let serve_dir = state_dir.join("locks/serve");
            fs::create_dir_all(&serve_dir).unwrap();
            let pending = serve_dir.join("999-pending.lock");
            let handle = OpenOptions::new()
                .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE_ACCESS)
                .create_new(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                .open(&pending)
                .unwrap();
            umbel_windows::delete::delete_by_handle(&handle).unwrap();
            let closer = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(30));
                drop(handle);
            });
            assert_eq!(probe_servers(&state_dir), ServerPresence::None);
            closer.join().unwrap();
        }

        // 2. Concurrent clean server exit while probing must never return `Unknown`.
        {
            let dir = tempfile::tempdir().unwrap();
            let state_dir = dir.path().join("state");
            let done = Arc::new(AtomicBool::new(false));
            let worker_dir = state_dir.clone();
            let worker_done = Arc::clone(&done);
            let worker = std::thread::spawn(move || {
                for _ in 0..25 {
                    let guard = acquire_single_serve_guard(&worker_dir).unwrap();
                    std::thread::sleep(Duration::from_millis(2));
                    drop(guard);
                }
                worker_done.store(true, Ordering::Release);
            });
            while !done.load(Ordering::Acquire) {
                let res = probe_servers(&state_dir);
                assert!(
                    matches!(res, ServerPresence::None | ServerPresence::Running(1)),
                    "concurrent clean exit must not produce Unknown: {res:?}"
                );
            }
            worker.join().unwrap();
            assert_eq!(probe_servers(&state_dir), ServerPresence::None);
        }
    }
}
