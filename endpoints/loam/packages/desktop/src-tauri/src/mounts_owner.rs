//! Owner-only regular-file checks and reads for `mounts.json`, `models.json`, key files and
//! `inbound.json` (phase 6 specification, 10.3 and 10.8; phase 5 specification, 4.2; #3842).

use super::PERMISSIONS;
use std::path::Path;

/// Why [`read_owner_only`] read nothing.
#[derive(Debug, PartialEq, Eq)]
pub enum Unread {
    /// Nothing is at the path.
    Missing,
    /// Something is, but not a file only its owner can read, or it cannot be read.
    Denied,
    /// Over the bound.
    TooLarge,
}

/// Opens `path` read-only and checks that it is a regular file only its owner can read, returning the verified
/// open handle so callers read from the exact handle that passed the check (phase 5's step 2, #3842). On POSIX
/// the open refuses symlinks (`O_NOFOLLOW | O_NONBLOCK`) and checks uid/mode on the handle; on Windows it opens
/// with `FILE_FLAG_OPEN_REPARSE_POINT` and `FILE_SHARE_READ | FILE_SHARE_DELETE` (never write, so atomic rename
/// over a stale file succeeds while a reader holds it), refuses reparse points on the handle, and checks the
/// security descriptor directly via `GetSecurityInfo`.
pub(crate) fn open_owner_only_read(path: &Path) -> Result<std::fs::File, Unread> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A link is refused at the open; a FIFO opens at once, and its metadata then refuses it, rather than block.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_SHARE_READ: u32 = 0x1;
        const FILE_SHARE_DELETE: u32 = 0x4;
        options
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Err(Unread::Missing),
        Err(_) => return Err(Unread::Denied),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let metadata = file.metadata().map_err(|_| Unread::Denied)?;
        // SAFETY: `geteuid` has no preconditions and cannot fail.
        let user = unsafe { libc::geteuid() };
        if !metadata.is_file()
            || metadata.uid() != user
            || metadata.permissions().mode() & 0o777 != 0o600
        {
            return Err(Unread::Denied);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use std::os::windows::io::AsRawHandle;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        let metadata = file.metadata().map_err(|_| Unread::Denied)?;
        if !metadata.is_file()
            || (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || !handle_owner_only(file.as_raw_handle())
        {
            return Err(Unread::Denied);
        }
    }
    Ok(file)
}

/// A file only its owner can read, read from the handle its check was made on ([`open_owner_only_read`]).
pub fn read_owner_only(path: &Path, max: usize) -> Result<Vec<u8>, Unread> {
    use std::io::Read;
    let file = open_owner_only_read(path)?;
    let mut bytes = Vec::new();
    file.take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Unread::Denied)?;
    if bytes.len() > max {
        return Err(Unread::TooLarge);
    }
    Ok(bytes)
}

/// `mounts.json` only its owner can read (10.3), or `DESKTOP_MOUNTS_PERMISSIONS`.
pub fn permissions(path: &Path) -> Result<(), &'static str> {
    if owner_only(path) {
        Ok(())
    } else {
        Err(PERMISSIONS)
    }
}

/// Whether an open file is one only its owner can read, by its own handle: on POSIX owned by this user with mode
/// exactly 0600, on Windows by its security descriptor. `inbound.json` is checked this way before its token is written
/// (phase 6 specification, 10.8).
pub fn file_owner_only(file: &std::fs::File) -> bool {
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // SAFETY: `geteuid` has no preconditions and cannot fail.
        let user = unsafe { libc::geteuid() };
        metadata.uid() == user && metadata.permissions().mode() & 0o777 == 0o600
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use std::os::windows::io::AsRawHandle;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) == 0
            && handle_owner_only(file.as_raw_handle())
    }
}

/// Whether `path` is a file only its owner can read: on POSIX owned by this user, mode exactly 0600. The rule
/// `mounts.json`, `models.json` and a model's key file share (phase 5 specification, 4.2).
#[cfg(unix)]
pub fn owner_only(path: &Path) -> bool {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    // SAFETY: `geteuid` has no preconditions and cannot fail.
    let user = unsafe { libc::geteuid() };
    metadata.is_file() && metadata.uid() == user && metadata.permissions().mode() & 0o777 == 0o600
}

/// Windows: owned by this user, and every allowing entry of its DACL is this user's. Read directly from the
/// open file handle with `GetSecurityInfo`, failing closed on a NULL DACL, an unreadable descriptor, or any
/// non-standard ACE type that could grant access to another principal.
#[cfg(windows)]
pub fn owner_only(path: &Path) -> bool {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::io::AsRawHandle;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_SHARE_DELETE: u32 = 0x4;
    let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
    else {
        return false;
    };
    file.metadata().is_ok_and(|metadata| {
        metadata.is_file() && (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) == 0
    }) && handle_owner_only(file.as_raw_handle())
}

#[cfg(windows)]
pub(crate) fn handle_owner_only(handle: std::os::windows::io::RawHandle) -> bool {
    use std::ffi::c_void;
    use std::mem::{offset_of, size_of};
    use std::ptr::{addr_of, addr_of_mut, null_mut};
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, LocalFree};
    use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation,
        DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetAclInformation, GetLengthSid,
        GetTokenInformation, IsValidAcl, IsValidSid, OWNER_SECURITY_INFORMATION,
        PSECURITY_DESCRIPTOR, PSID, TOKEN_QUERY, TOKEN_USER, TokenUser,
    };
    use windows_sys::Win32::Storage::FileSystem::{FILE_TYPE_DISK, GetFileType};
    use windows_sys::Win32::System::SystemServices::{
        ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    // Only a real disk file (never a pipe, console or character device).
    // SAFETY: `handle` is a live file handle owned by the caller.
    if unsafe { GetFileType(handle as HANDLE) } != FILE_TYPE_DISK {
        return false;
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was opened by `OpenProcessToken` and is closed once here.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    struct LocalAllocGuard(PSECURITY_DESCRIPTOR);
    impl Drop for LocalAllocGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was allocated by `GetSecurityInfo` and must be freed with `LocalFree`.
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    let mut token: HANDLE = null_mut();
    // SAFETY: `GetCurrentProcess` returns a pseudo-handle valid for the calling process; `token` is written on success.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return false;
    }
    let _token_guard = HandleGuard(token);

    let mut needed: u32 = 0;
    // SAFETY: passing a null buffer with size 0 queries the required byte length in `needed`.
    unsafe {
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut needed);
    }
    if (needed as usize) < size_of::<TOKEN_USER>() {
        return false;
    }
    // `Vec<u64>` guarantees pointer alignment for `TOKEN_USER`.
    let words = (needed as usize).div_ceil(size_of::<u64>());
    let Some(buf_bytes) = words
        .checked_mul(size_of::<u64>())
        .and_then(|bytes| u32::try_from(bytes).ok())
    else {
        return false;
    };
    let mut token_buf = vec![0u64; words];
    // SAFETY: `token_buf` is valid, writable and properly aligned for `TOKEN_USER` with size `buf_bytes`.
    if unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            token_buf.as_mut_ptr().cast::<c_void>(),
            buf_bytes,
            &mut needed,
        )
    } == 0
    {
        return false;
    }
    // SAFETY: `GetTokenInformation(TokenUser)` populated a `TOKEN_USER` at the start of `token_buf`, whose SID
    // points inside `token_buf` and lives as long as `token_buf`.
    let user_sid: PSID = unsafe { (*(token_buf.as_ptr().cast::<TOKEN_USER>())).User.Sid };
    // SAFETY: `IsValidSid` checks whether the SID pointer has a valid header.
    if user_sid.is_null() || unsafe { IsValidSid(user_sid) } == 0 {
        return false;
    }

    let mut owner_sid: PSID = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: `handle` is an open file handle; `GetSecurityInfo` writes `owner_sid`, `dacl` (pointers into `sd`)
    // and `sd`, which `_sd_guard` frees with `LocalFree` on success.
    let status = unsafe {
        GetSecurityInfo(
            handle as HANDLE,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner_sid,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut sd,
        )
    };
    if status != ERROR_SUCCESS || sd.is_null() {
        return false;
    }
    let _sd_guard = LocalAllocGuard(sd);
    // A missing owner or a NULL DACL (which grants Everyone full access on Windows) fails closed.
    if owner_sid.is_null() || dacl.is_null() || unsafe { IsValidAcl(dacl.cast_const()) } == 0 {
        return false;
    }
    // SAFETY: `owner_sid` and `user_sid` are non-null pointers into live buffers (`sd` and `token_buf`).
    if unsafe { IsValidSid(owner_sid) == 0 || EqualSid(owner_sid, user_sid) == 0 } {
        return false;
    }

    let mut acl_info = ACL_SIZE_INFORMATION {
        AceCount: 0,
        AclBytesInUse: 0,
        AclBytesFree: 0,
    };
    // SAFETY: `dacl` is a valid ACL inside `sd`; `acl_info` has the exact size for `AclSizeInformation`.
    if unsafe {
        GetAclInformation(
            dacl.cast_const(),
            addr_of_mut!(acl_info).cast::<c_void>(),
            size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    } == 0
    {
        return false;
    }

    let sid_offset = offset_of!(ACCESS_ALLOWED_ACE, SidStart);
    for index in 0..acl_info.AceCount {
        let mut ace_ptr: *mut c_void = null_mut();
        // SAFETY: `index < acl_info.AceCount` for the live `dacl`.
        if unsafe { GetAce(dacl.cast_const(), index, &mut ace_ptr) } == 0 || ace_ptr.is_null() {
            return false;
        }
        // SAFETY: every ACE in a valid Windows ACL begins with an `ACE_HEADER`.
        let header = unsafe { &*(ace_ptr.cast::<ACE_HEADER>()) };
        match u32::from(header.AceType) {
            ACCESS_ALLOWED_ACE_TYPE => {
                // A valid Windows SID header is 8 bytes (Revision + SubAuthorityCount + 6-byte IdentifierAuthority).
                let ace_size = usize::from(header.AceSize);
                if ace_size < sid_offset + 8 {
                    return false;
                }
                // SAFETY: an `ACCESS_ALLOWED_ACE_TYPE` entry is an `ACCESS_ALLOWED_ACE` whose `SidStart` field
                // is the first DWORD of the trustee's SID.
                let ace = ace_ptr.cast::<ACCESS_ALLOWED_ACE>();
                let sid = unsafe { addr_of!((*ace).SidStart).cast_mut().cast::<c_void>() };
                if unsafe { IsValidSid(sid) } == 0 {
                    return false;
                }
                // SAFETY: `sid` passed `IsValidSid`, so `GetLengthSid` reads its validated length.
                let sid_len = unsafe { GetLengthSid(sid) } as usize;
                if ace_size < sid_offset + sid_len || unsafe { EqualSid(sid, user_sid) } == 0 {
                    return false;
                }
            }
            ACCESS_DENIED_ACE_TYPE => {
                // Deny ACEs restrict access and never grant it to another principal.
            }
            // Any other ACE type (object, callback, compound, or unknown) could grant access: fail closed.
            _ => return false,
        }
    }
    true
}
