//! `inbound.json` (phase 6 specification, 10.8): where the running desktop's inbound endpoint listens, its token for
//! this run and the host's process id, in a file only the profile's owner can read. The Rust host writes it at start
//! and deletes it at exit; the stdio bridge and `--print-connection` read it. The token is section 13's second
//! exception (D108, D140): written here and printed by `--print-connection`, nowhere else.
use crate::mounts::{Unread, file_owner_only, owner_only, read_owner_only};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

/// The file's name in the data directory.
pub const FILE: &str = "inbound.json";
/// The file could not be made, or read, as one only its owner can read: nothing is served, or the bridge refuses it.
pub const PERMISSIONS: &str = "DESKTOP_INBOUND_PERMISSIONS";
/// No running desktop to reach: the bridge's answer, with [`UNAVAILABLE_SUGGESTION`].
pub const UNAVAILABLE: &str = "DESKTOP_INBOUND_UNAVAILABLE";
pub const UNAVAILABLE_SUGGESTION: &str = "Open Loam, then retry";
/// The app's identifier (`tauri.conf.json`), whose folder under the platform's data directory is Tauri's
/// `app_data_dir`.
pub const IDENTIFIER: &str = "dev.lushly.loam";
/// The bound on the file's size when it is read.
const FILE_MAX: usize = 4096;

/// What the file holds.
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq, Clone)]
#[serde(deny_unknown_fields)]
pub struct Connection {
    /// `http://127.0.0.1:<port>/mcp`: `127.0.0.1`, since Windows resolves `localhost` to `::1` first.
    pub url: String,
    pub port: u16,
    /// 32 random bytes, base64url, made at this start.
    pub token: String,
    /// The host's process id.
    pub pid: u32,
}

impl Connection {
    pub fn new(port: u16, token: String) -> Self {
        Self {
            url: format!("http://127.0.0.1:{port}/mcp"),
            port,
            token,
            pid: std::process::id(),
        }
    }
}

/// The data directory the app uses: `LOAM_DESKTOP_DATA_DIR`, else Tauri's `app_data_dir`, the platform's data
/// directory and [`IDENTIFIER`], which the bridge finds without starting Tauri.
pub fn data_directory() -> Option<PathBuf> {
    if let Some(data) = std::env::var_os(crate::DATA_DIRECTORY) {
        return Some(PathBuf::from(data));
    }
    let home = || std::env::var_os("HOME").map(PathBuf::from);
    let base = if cfg!(windows) {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        home().map(|home| home.join("Library").join("Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .or_else(|| home().map(|home| home.join(".local").join("share")))
    };
    base.map(|base| base.join(IDENTIFIER))
}

/// Writes `connection` to `<data>/inbound.json`, owner-only from the start ([`write_owner_only`]). A volume that cannot
/// keep the rule (FAT, some network shares) is [`PERMISSIONS`], and no file is left.
pub fn write(data: &Path, connection: &Connection) -> Result<(), &'static str> {
    let text = serde_json::to_vec(connection).expect("a connection serialises");
    write_owner_only(&data.join(FILE), &text).map_err(|_| PERMISSIONS)
}

/// Why [`write_owner_only`] wrote nothing.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Unwritten {
    /// The volume did not keep the owner-only rule on what was made.
    NotOwnerOnly,
    /// Creating, writing, syncing or renaming the file failed (no space, a locked or missing folder).
    Io,
}

/// Writes `bytes` to `path`, owner-only from the start: a temporary file beside it created with mode 0600 (POSIX) or
/// a protected DACL for this user alone (Windows), written, synced and checked, then renamed into place over what was
/// there, and the folder synced. `inbound.json` and the materializer's `mounts.json`, `models.json` and
/// `desktop-state.json` (phase 5 no-terminal amendment, 9.2) are written this way. On failure no file is left.
pub(crate) fn write_owner_only(path: &Path, bytes: &[u8]) -> Result<(), Unwritten> {
    let name = path.file_name().ok_or(Unwritten::Io)?.to_string_lossy();
    let temporary = path.with_file_name(format!("{name}.{}.tmp", std::process::id()));
    let _ = std::fs::remove_file(&temporary);
    let fail = |why: Unwritten| {
        let _ = std::fs::remove_file(&temporary);
        Err(why)
    };
    // The rule is checked on the new file's own handle before anything is written, since a volume may accept the
    // mode or the DACL and keep neither; a secret never reaches a file others could read.
    // A folder that cannot be written is not the rule failing: only the checks below are.
    let Ok(mut file) = create_owner_only(&temporary) else {
        return fail(Unwritten::Io);
    };
    if !file_owner_only(&file) {
        drop(file);
        return fail(Unwritten::NotOwnerOnly);
    }
    if file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .is_err()
    {
        drop(file);
        return fail(Unwritten::Io);
    }
    drop(file);
    // And checked again on what was made, by its path, before and after the rename.
    if !owner_only(&temporary) {
        return fail(Unwritten::NotOwnerOnly);
    }
    if std::fs::rename(&temporary, path).is_err() {
        return fail(Unwritten::Io);
    }
    if !owner_only(path) {
        let _ = std::fs::remove_file(path);
        return Err(Unwritten::NotOwnerOnly);
    }
    // The rename made durable where the volume allows it, so a commit point survives a power loss once this returns.
    // Best effort: the file is in place either way, and some volumes (FUSE, network shares) refuse a folder's `fsync`.
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty());
    let _ = sync_directory(parent.unwrap_or(Path::new(".")));
    Ok(())
}

/// A directory's entries flushed to the disk (POSIX `fsync` on the directory), so a rename into it is durable. On
/// Windows this does nothing: `std::fs::rename` does not ask for `MOVEFILE_WRITE_THROUGH`, so a rename there may still
/// sit in the cache at a power loss, an honest limit startup's reconciliation (step 9b3) covers.
pub(crate) fn sync_directory(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::fs::File::open(path)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

/// Deletes `<data>/inbound.json` if it is this process's own, so an exit never removes another run's file.
pub fn remove(data: &Path) {
    let path = data.join(FILE);
    if read(data).is_ok_and(|connection| connection.pid == std::process::id()) {
        let _ = std::fs::remove_file(path);
    }
}

/// `<data>/inbound.json`, refused unless only its owner can read it ([`PERMISSIONS`]), or [`UNAVAILABLE`] when it is
/// missing or not one.
pub fn read(data: &Path) -> Result<Connection, &'static str> {
    match read_owner_only(&data.join(FILE), FILE_MAX) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE),
        Err(Unread::Missing | Unread::TooLarge) => Err(UNAVAILABLE),
        Err(Unread::Denied) => Err(PERMISSIONS),
    }
}

/// Whether a process with this id runs as this user: the check the bridge makes before it sends the token.
#[cfg(unix)]
pub fn running(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 checks for the process and permission to signal it, and sends nothing. Another user's
    // process answers `EPERM`, which is refused too.
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

/// Whether a process with this id is still running.
#[cfg(windows)]
pub fn running(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: `OpenProcess` returns null or a handle this function closes; `GetExitCodeProcess` writes `code`.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return false;
        }
        let mut code = 0u32;
        let alive = GetExitCodeProcess(process, &mut code) != 0 && code == STILL_ACTIVE as u32;
        CloseHandle(process);
        alive
    }
}

/// Verifies that the directory holding `desktop-state.lock` is a real directory (not a symlink or
/// junction) and, on Unix, is owned by this user and not group/world writable (`mode & 0o022 == 0`)
/// so another user cannot unlink or replace the lock pathname while a process holds its inode.
pub(crate) fn check_lock_dir(dir: &Path) -> Result<(), Unwritten> {
    let metadata = match std::fs::symlink_metadata(dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(Unwritten::NotOwnerOnly);
        }
        Err(_) => return Err(Unwritten::Io),
    };
    if !metadata.is_dir() {
        return Err(Unwritten::NotOwnerOnly);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // SAFETY: `geteuid` has no preconditions and cannot fail.
        let user = unsafe { libc::geteuid() };
        if metadata.uid() != user || (metadata.permissions().mode() & 0o022) != 0 {
            return Err(Unwritten::NotOwnerOnly);
        }
    }
    Ok(())
}

/// Ensures `path` exists as a directory (mode `0700` on Unix when newly created), never following a
/// symlink at `path` itself.
pub(crate) fn ensure_dir(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => return Ok(()),
        Ok(_) => return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

/// Ensures `path` exists as an owner-only directory (`0700` on Unix; protected DACL on Windows
/// via `CreateDirectoryW`), never following a symlink at `path`. When `path` already exists,
/// verifies owner-only permissions on both Unix and Windows.
pub(crate) fn ensure_dir_owner_only(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        ensure_dir(path)?;
        let meta = std::fs::symlink_metadata(path)?;
        // SAFETY: `geteuid` has no preconditions and cannot fail.
        let uid = unsafe { libc::geteuid() };
        if !meta.is_dir() || meta.file_type().is_symlink() || meta.uid() != uid {
            return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        }
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
        let after = std::fs::symlink_metadata(path)?;
        if !after.is_dir() || after.uid() != uid || (after.permissions().mode() & 0o077) != 0 {
            return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        match std::fs::symlink_metadata(path) {
            Ok(_) => return verify_existing_dir_owner_only_windows(path),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
            && std::fs::symlink_metadata(parent).is_err()
        {
            ensure_dir_owner_only(parent)?;
        }
        create_dir_owner_only_windows(path)
    }
}

#[cfg(windows)]
fn verify_existing_dir_owner_only_windows(path: &Path) -> std::io::Result<()> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::io::AsRawHandle;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const READ_CONTROL: u32 = 0x0002_0000;
    const FILE_SHARE_READ: u32 = 1;
    const FILE_SHARE_WRITE: u32 = 2;
    let meta = std::fs::symlink_metadata(path)?;
    if !meta.is_dir() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
    }
    let file = std::fs::OpenOptions::new()
        .access_mode(READ_CONTROL)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let opened = file.metadata()?;
    if !opened.is_dir()
        || (opened.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || !crate::mounts::handle_owner_only(file.as_raw_handle())
    {
        return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
    }
    Ok(())
}

#[cfg(windows)]
fn create_dir_owner_only_windows(path: &Path) -> std::io::Result<()> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, HANDLE};
    use windows_sys::Win32::Security::{
        ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AddAccessAllowedAce, GetLengthSid,
        GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor, IsValidSid, PSID,
        SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR, SetSecurityDescriptorControl,
        SetSecurityDescriptorDacl, SetSecurityDescriptorOwner, TOKEN_QUERY, TOKEN_USER, TokenUser,
    };
    use windows_sys::Win32::Storage::FileSystem::{CreateDirectoryW, FILE_ALL_ACCESS};
    use windows_sys::Win32::System::SystemServices::SECURITY_DESCRIPTOR_REVISION;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let denied = || std::io::Error::from(std::io::ErrorKind::PermissionDenied);
    let mut token: HANDLE = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(denied());
    }
    let mut needed = 0u32;
    unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &mut needed) };
    let mut user = vec![0u64; (needed as usize).div_ceil(size_of::<u64>()).max(1)];
    let size = (user.len() * size_of::<u64>()) as u32;
    let read = unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            user.as_mut_ptr().cast::<c_void>(),
            size,
            &mut needed,
        )
    };
    unsafe { CloseHandle(token) };
    if read == 0 || (needed as usize) < size_of::<TOKEN_USER>() {
        return Err(denied());
    }
    let sid: PSID = unsafe { (*(user.as_ptr().cast::<TOKEN_USER>())).User.Sid };
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return Err(denied());
    }
    let sid_length = unsafe { GetLengthSid(sid) } as usize;
    let acl_size =
        size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() - size_of::<u32>() + sid_length;
    let mut acl = vec![0u64; acl_size.div_ceil(size_of::<u64>())];
    let acl_ptr = acl.as_mut_ptr().cast::<ACL>();
    let mut descriptor: SECURITY_DESCRIPTOR = unsafe { std::mem::zeroed() };
    let descriptor_ptr = (&mut descriptor as *mut SECURITY_DESCRIPTOR).cast::<c_void>();
    let built = unsafe {
        InitializeAcl(acl_ptr, acl_size as u32, ACL_REVISION) != 0
            && AddAccessAllowedAce(acl_ptr, ACL_REVISION, FILE_ALL_ACCESS, sid) != 0
            && InitializeSecurityDescriptor(descriptor_ptr, SECURITY_DESCRIPTOR_REVISION) != 0
            && SetSecurityDescriptorOwner(descriptor_ptr, sid, 0) != 0
            && SetSecurityDescriptorDacl(descriptor_ptr, 1, acl_ptr, 0) != 0
            && SetSecurityDescriptorControl(descriptor_ptr, SE_DACL_PROTECTED, SE_DACL_PROTECTED)
                != 0
    };
    if !built {
        return Err(denied());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor_ptr,
        bInheritHandle: 0,
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `wide` is NUL-terminated UTF-16; `attributes` and its buffers outlive the call.
    if unsafe { CreateDirectoryW(wide.as_ptr(), &attributes) } != 0 {
        return Ok(());
    }
    let err = std::io::Error::last_os_error();
    if err.raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32) {
        verify_existing_dir_owner_only_windows(path)
    } else {
        Err(err)
    }
}

/// Opens or creates an owner-only lock file at `path` without following symlinks, verifying
/// [`check_lock_dir`] on the parent directory and [`file_owner_only`] on the opened handle. On
/// Windows, opens with `FILE_SHARE_READ | FILE_SHARE_WRITE` (and no `FILE_SHARE_DELETE`) so
/// multiple processes can open the same file and contend on `LockFileEx` without any process
/// unlinking or renaming it while held.
pub(crate) fn open_lock_owner_only(path: &Path) -> Result<std::fs::File, Unwritten> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or(Unwritten::Io)?;
    check_lock_dir(parent)?;
    for _ in 0..3 {
        match create_lock_owner_only(path) {
            Ok(file) => {
                if !file_owner_only(&file) {
                    drop(file);
                    let _ = std::fs::remove_file(path);
                    return Err(Unwritten::NotOwnerOnly);
                }
                return Ok(file);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                match open_existing_lock_owner_only(path) {
                    Ok(file) => return Ok(file),
                    Err(ExistingLockError::NotFound) => continue,
                    Err(ExistingLockError::NotOwnerOnly) => return Err(Unwritten::NotOwnerOnly),
                    Err(ExistingLockError::Io) => return Err(Unwritten::Io),
                }
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::PermissionDenied
                    && std::fs::symlink_metadata(path).is_ok() =>
            {
                return Err(Unwritten::NotOwnerOnly);
            }
            Err(_) => return Err(Unwritten::Io),
        }
    }
    Err(Unwritten::Io)
}

enum ExistingLockError {
    NotFound,
    NotOwnerOnly,
    Io,
}

#[cfg(unix)]
fn create_lock_owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(unix)]
fn open_existing_lock_owner_only(path: &Path) -> Result<std::fs::File, ExistingLockError> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ExistingLockError::NotFound);
        }
        Err(error)
            if matches!(
                error.raw_os_error(),
                Some(libc::ELOOP | libc::EISDIR | libc::ENXIO)
            ) =>
        {
            return Err(ExistingLockError::NotOwnerOnly);
        }
        Err(error)
            if error.kind() == std::io::ErrorKind::PermissionDenied
                && std::fs::symlink_metadata(path).is_ok() =>
        {
            return Err(ExistingLockError::NotOwnerOnly);
        }
        Err(_) => return Err(ExistingLockError::Io),
    };
    if !file_owner_only(&file) {
        return Err(ExistingLockError::NotOwnerOnly);
    }
    Ok(file)
}

#[cfg(windows)]
fn create_lock_owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    create_owner_only_with(
        path,
        FILE_GENERIC_READ | FILE_GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
    )
}

#[cfg(windows)]
fn open_existing_lock_owner_only(path: &Path) -> Result<std::fs::File, ExistingLockError> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => return Err(ExistingLockError::NotOwnerOnly),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ExistingLockError::NotFound);
        }
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            return Err(ExistingLockError::NotOwnerOnly);
        }
        Err(_) => return Err(ExistingLockError::Io),
    }
    let file = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ExistingLockError::NotFound);
        }
        Err(error)
            if error.kind() == std::io::ErrorKind::PermissionDenied
                && std::fs::symlink_metadata(path).is_ok() =>
        {
            return Err(ExistingLockError::NotOwnerOnly);
        }
        Err(_) => return Err(ExistingLockError::Io),
    };
    let still_file = std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file());
    if !still_file || !file_owner_only(&file) {
        return Err(ExistingLockError::NotOwnerOnly);
    }
    Ok(file)
}

#[cfg(unix)]
fn create_owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(windows)]
fn create_owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    use windows_sys::Win32::Storage::FileSystem::FILE_GENERIC_WRITE;
    create_owner_only_with(path, FILE_GENERIC_WRITE, 0)
}

/// A new file whose security descriptor is set as it is created, before anything is written: this user as owner and
/// a protected DACL with one entry, full control for this user, so nothing is inherited. Never a spawned `icacls`.
#[cfg(windows)]
fn create_owner_only_with(
    path: &Path,
    desired_access: u32,
    share_mode: u32,
) -> std::io::Result<std::fs::File> {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::{
        ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AddAccessAllowedAce, GetLengthSid,
        GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor, IsValidSid, PSID,
        SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR, SetSecurityDescriptorControl,
        SetSecurityDescriptorDacl, SetSecurityDescriptorOwner, TOKEN_QUERY, TOKEN_USER, TokenUser,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CREATE_NEW, CreateFileW, FILE_ALL_ACCESS, FILE_ATTRIBUTE_NORMAL,
        FILE_FLAG_OPEN_REPARSE_POINT,
    };
    use windows_sys::Win32::System::SystemServices::SECURITY_DESCRIPTOR_REVISION;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let denied = || std::io::Error::from(std::io::ErrorKind::PermissionDenied);
    let mut token: HANDLE = null_mut();
    // SAFETY: the pseudo-handle is valid for this process; `token` is written on success and closed below.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(denied());
    }
    let mut needed = 0u32;
    // SAFETY: a null buffer of size 0 asks for the length.
    unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &mut needed) };
    // `Vec<u64>` keeps `TOKEN_USER` aligned.
    let mut user = vec![0u64; (needed as usize).div_ceil(size_of::<u64>()).max(1)];
    let size = (user.len() * size_of::<u64>()) as u32;
    // SAFETY: `user` is writable for `size` bytes and aligned for `TOKEN_USER`.
    let read = unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            user.as_mut_ptr().cast::<c_void>(),
            size,
            &mut needed,
        )
    };
    // SAFETY: `token` was opened above and is closed once.
    unsafe { CloseHandle(token) };
    if read == 0 || (needed as usize) < size_of::<TOKEN_USER>() {
        return Err(denied());
    }
    // SAFETY: `GetTokenInformation` wrote a `TOKEN_USER` at the buffer's start; its SID points into `user`.
    let sid: PSID = unsafe { (*(user.as_ptr().cast::<TOKEN_USER>())).User.Sid };
    // SAFETY: `IsValidSid` reads the SID's header.
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return Err(denied());
    }
    // SAFETY: `sid` is valid.
    let sid_length = unsafe { GetLengthSid(sid) } as usize;
    let acl_size =
        size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() - size_of::<u32>() + sid_length;
    // `Vec<u64>` keeps the ACL DWORD-aligned, as `InitializeAcl` requires.
    let mut acl = vec![0u64; acl_size.div_ceil(size_of::<u64>())];
    let acl_ptr = acl.as_mut_ptr().cast::<ACL>();
    // SAFETY: `descriptor` is a plain struct `InitializeSecurityDescriptor` fills; `acl` is writable for `acl_size`
    // bytes; `sid` outlives every call, as do `acl` and `descriptor`, which the descriptor only points to.
    let mut descriptor: SECURITY_DESCRIPTOR = unsafe { std::mem::zeroed() };
    let descriptor_ptr = (&mut descriptor as *mut SECURITY_DESCRIPTOR).cast::<c_void>();
    let built = unsafe {
        InitializeAcl(acl_ptr, acl_size as u32, ACL_REVISION) != 0
            && AddAccessAllowedAce(acl_ptr, ACL_REVISION, FILE_ALL_ACCESS, sid) != 0
            && InitializeSecurityDescriptor(descriptor_ptr, SECURITY_DESCRIPTOR_REVISION) != 0
            && SetSecurityDescriptorOwner(descriptor_ptr, sid, 0) != 0
            && SetSecurityDescriptorDacl(descriptor_ptr, 1, acl_ptr, 0) != 0
            && SetSecurityDescriptorControl(descriptor_ptr, SE_DACL_PROTECTED, SE_DACL_PROTECTED)
                != 0
    };
    if !built {
        return Err(denied());
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor_ptr,
        bInheritHandle: 0,
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `wide` is a NUL-terminated path; `attributes` and what it points to live through the call.
    // `CREATE_NEW | FILE_FLAG_OPEN_REPARSE_POINT` refuses an existing file, directory, or dangling symlink.
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            desired_access,
            share_mode,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `handle` is a new file handle this `File` now owns.
    Ok(unsafe { std::fs::File::from_raw_handle(handle) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_is_owner_only_from_the_start_and_only_this_run_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let connection = Connection::new(4321, "token".into());
        assert_eq!(connection.url, "http://127.0.0.1:4321/mcp");
        write(dir.path(), &connection).unwrap();
        assert!(owner_only(&dir.path().join(FILE)));
        assert_eq!(read(dir.path()).unwrap(), connection);
        // No temporary file is left beside it.
        let names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from(FILE)]);
        // A second write replaces it (a crash left the last run's).
        let next = Connection::new(4322, "other".into());
        write(dir.path(), &next).unwrap();
        assert_eq!(read(dir.path()).unwrap(), next);
        // Another run's file is not this exit's to remove.
        let foreign = Connection {
            pid: std::process::id().wrapping_add(1),
            ..next.clone()
        };
        write(dir.path(), &foreign).unwrap();
        remove(dir.path());
        assert!(dir.path().join(FILE).exists());
        write(dir.path(), &next).unwrap();
        remove(dir.path());
        assert!(!dir.path().join(FILE).exists());
        assert_eq!(read(dir.path()).err(), Some(UNAVAILABLE));
    }

    #[cfg(unix)]
    #[test]
    fn a_file_others_can_read_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), &Connection::new(1, "t".into())).unwrap();
        let path = dir.path().join(FILE);
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(read(dir.path()).err(), Some(PERMISSIONS));
        // A link in its place is refused, not followed.
        std::fs::remove_file(&path).unwrap();
        let target = dir.path().join("elsewhere");
        std::fs::write(&target, "{}").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        assert_eq!(read(dir.path()).err(), Some(PERMISSIONS));
    }

    #[cfg(windows)]
    #[test]
    fn windows_inbound_json_dacl_is_protected_and_owner_only() {
        use std::ffi::c_void;
        use std::mem::size_of;
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use std::ptr::{addr_of, addr_of_mut, null_mut};
        use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, LocalFree};
        use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
        use windows_sys::Win32::Security::{
            ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation,
            DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetAclInformation,
            GetSecurityDescriptorControl, GetTokenInformation, INHERITED_ACE, IsValidAcl,
            IsValidSid, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SE_DACL_PROTECTED,
            SECURITY_DESCRIPTOR_CONTROL, TOKEN_QUERY, TOKEN_USER, TokenUser,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
        };
        use windows_sys::Win32::System::SystemServices::ACCESS_ALLOWED_ACE_TYPE;
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), &Connection::new(4321, "tok".into())).unwrap();
        let path = dir.path().join(FILE);
        let file = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)
            .unwrap();

        let mut token: HANDLE = null_mut();
        assert_ne!(
            unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) },
            0
        );
        let mut needed = 0u32;
        unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &mut needed) };
        let mut user_buf = vec![0u64; (needed as usize).div_ceil(size_of::<u64>()).max(1)];
        let user_buf_bytes = (user_buf.len() * size_of::<u64>()) as u32;
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                user_buf.as_mut_ptr().cast::<c_void>(),
                user_buf_bytes,
                &mut needed,
            )
        };
        unsafe { CloseHandle(token) };
        assert_ne!(ok, 0);
        let user_sid: PSID = unsafe { (*(user_buf.as_ptr().cast::<TOKEN_USER>())).User.Sid };
        assert!(!user_sid.is_null() && unsafe { IsValidSid(user_sid) } != 0);

        let mut owner_sid: PSID = null_mut();
        let mut dacl: *mut ACL = null_mut();
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let status = unsafe {
            GetSecurityInfo(
                file.as_raw_handle() as HANDLE,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner_sid,
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut sd,
            )
        };
        assert_eq!(status, ERROR_SUCCESS);
        assert!(!sd.is_null());

        let mut control: SECURITY_DESCRIPTOR_CONTROL = 0;
        let mut revision: u32 = 0;
        let got_control = unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) };
        let valid_owner = !owner_sid.is_null()
            && unsafe { IsValidSid(owner_sid) != 0 && EqualSid(owner_sid, user_sid) != 0 };
        let valid_dacl = !dacl.is_null() && unsafe { IsValidAcl(dacl.cast_const()) != 0 };
        let mut acl_info = ACL_SIZE_INFORMATION {
            AceCount: 0,
            AclBytesInUse: 0,
            AclBytesFree: 0,
        };
        let got_acl = valid_dacl
            && unsafe {
                GetAclInformation(
                    dacl.cast_const(),
                    addr_of_mut!(acl_info).cast::<c_void>(),
                    size_of::<ACL_SIZE_INFORMATION>() as u32,
                    AclSizeInformation,
                )
            } != 0;
        let mut single_explicit_owner_ace = false;
        if got_acl && acl_info.AceCount == 1 {
            let mut ace_ptr: *mut c_void = null_mut();
            if unsafe { GetAce(dacl.cast_const(), 0, &mut ace_ptr) } != 0 && !ace_ptr.is_null() {
                let header = unsafe { &*(ace_ptr.cast::<ACE_HEADER>()) };
                let ace = ace_ptr.cast::<ACCESS_ALLOWED_ACE>();
                let ace_sid = unsafe { addr_of!((*ace).SidStart) }
                    .cast_mut()
                    .cast::<c_void>();
                single_explicit_owner_ace = u32::from(header.AceType) == ACCESS_ALLOWED_ACE_TYPE
                    && (u32::from(header.AceFlags) & INHERITED_ACE) == 0
                    && unsafe { IsValidSid(ace_sid) != 0 && EqualSid(ace_sid, user_sid) != 0 };
            }
        }
        unsafe { LocalFree(sd) };
        drop(file);

        assert_ne!(got_control, 0);
        assert_ne!(
            control & SE_DACL_PROTECTED,
            0,
            "inbound.json DACL must be protected against inheritance"
        );
        assert!(valid_owner, "inbound.json owner must be the current user");
        assert!(
            got_acl && acl_info.AceCount == 1 && single_explicit_owner_ace,
            "inbound.json DACL must have exactly one explicit allow ACE for the current user"
        );

        // Loosening the DACL so Everyone can read must cause `connection::read` to refuse it.
        let root = std::env::var_os("SystemRoot")
            .or_else(|| std::env::var_os("WINDIR"))
            .expect("SystemRoot must be set on Windows");
        let icacls = PathBuf::from(root).join("System32").join("icacls.exe");
        let grant = std::process::Command::new(icacls)
            .arg(&path)
            .arg("/grant")
            .arg("*S-1-1-0:(R)")
            .output()
            .unwrap();
        assert!(
            grant.status.success(),
            "icacls failed: {}",
            String::from_utf8_lossy(&grant.stderr)
        );
        assert_eq!(read(dir.path()).err(), Some(PERMISSIONS));
    }

    #[cfg(windows)]
    #[test]
    fn windows_rename_replaces_stale_inbound_json_held_open_by_a_bridge() {
        use std::io::Read;

        let dir = tempfile::tempdir().unwrap();
        let stale = Connection::new(4321, "stale-token".into());
        let fresh = Connection::new(4322, "fresh-token".into());
        write(dir.path(), &stale).unwrap();

        let path = dir.path().join(FILE);
        // Hold the stale `inbound.json` open through the production `open_owner_only_read` helper itself,
        // so dropping `FILE_SHARE_DELETE` from production immediately fails this test (#3842 review).
        let mut held = crate::mounts::open_owner_only_read(&path).unwrap();

        write(dir.path(), &fresh).unwrap();

        let names: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from(FILE)]);
        assert_eq!(read(dir.path()).unwrap(), fresh);

        let mut held_bytes = Vec::new();
        held.read_to_end(&mut held_bytes).unwrap();
        assert_eq!(
            serde_json::from_slice::<Connection>(&held_bytes).unwrap(),
            stale
        );
    }

    #[test]
    fn this_process_is_running_and_a_finished_one_is_not() {
        assert!(running(std::process::id()));
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!running(pid));
    }

    #[test]
    fn the_data_directory_is_the_apps() {
        // The suite's variable wins; it is the one test that sets it, and restores it.
        let held = std::env::var_os(crate::DATA_DIRECTORY);
        // SAFETY: no other test in this binary reads or writes this variable.
        unsafe { std::env::set_var(crate::DATA_DIRECTORY, "/somewhere") };
        assert_eq!(data_directory(), Some(PathBuf::from("/somewhere")));
        match held {
            // SAFETY: as above.
            Some(value) => unsafe { std::env::set_var(crate::DATA_DIRECTORY, value) },
            None => unsafe { std::env::remove_var(crate::DATA_DIRECTORY) },
        }
        if std::env::var_os(crate::DATA_DIRECTORY).is_none() {
            assert!(data_directory().unwrap().ends_with(IDENTIFIER));
        }
    }
}
