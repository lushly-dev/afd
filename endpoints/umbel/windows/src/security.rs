//! A file's or directory's owner and discretionary ACL, and the SID of the user the process runs
//! as, each SID in its string form.
//!
//! The ACL is read from an open handle ([`security_of`]), so that the object judged is the one
//! that was opened; [`security_of_path`] opens the path (through symbolic links, as a read does)
//! for `READ_CONTROL` only. A NULL DACL, which grants everyone everything, is reported as one
//! entry allowing `Everyone` (`S-1-1-0`) `GENERIC_ALL`. An entry of a type this module does not
//! parse is an error, so that a caller judging the ACL fails closed rather than skip it.
#![allow(unsafe_code)]

use std::ffi::{OsString, c_void};
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo,
    SDDL_REVISION_1, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    ACE_HEADER, ACL, DACL_SECURITY_INFORMATION, GetAce, GetLengthSid, GetTokenInformation,
    INHERIT_ONLY_ACE, IsValidSid, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CREATE_NEW, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_LIST_DIRECTORY,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK,
    GetFileInformationByHandle, GetFileType, GetFinalPathNameByHandleW, READ_CONTROL,
    VOLUME_NAME_GUID, WRITE_DAC,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// `NT AUTHORITY\SYSTEM`.
pub const SYSTEM_SID: &str = "S-1-5-18";
/// `BUILTIN\Administrators`.
pub const ADMINISTRATORS_SID: &str = "S-1-5-32-544";
/// `Everyone`, whom a NULL DACL grants everything.
pub const EVERYONE_SID: &str = "S-1-1-0";
/// `GENERIC_ALL`, what a NULL DACL grants.
pub const GENERIC_ALL: u32 = 0x1000_0000;

// The ACE types of winnt.h this module parses. The allowed and denied types and their callback
// variants share a layout (header, mask, SID); the object types put flags and up to two GUIDs
// before the SID.
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0x0;
const ACCESS_DENIED_ACE_TYPE: u8 = 0x1;
const ACCESS_ALLOWED_OBJECT_ACE_TYPE: u8 = 0x5;
const ACCESS_DENIED_OBJECT_ACE_TYPE: u8 = 0x6;
const ACCESS_ALLOWED_CALLBACK_ACE_TYPE: u8 = 0x9;
const ACCESS_DENIED_CALLBACK_ACE_TYPE: u8 = 0xA;
const ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE: u8 = 0xB;
const ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE: u8 = 0xC;
// An object ACE's flags: which of its two GUIDs are present.
const ACE_OBJECT_TYPE_PRESENT: u32 = 0x1;
const ACE_INHERITED_OBJECT_TYPE_PRESENT: u32 = 0x2;

/// One access control entry of a DACL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ace {
    /// The trustee's SID, as `S-1-…`.
    pub sid: String,
    /// An allow entry (`false`: a deny entry).
    pub allow: bool,
    /// The access mask's 32 bits, generic rights included as written.
    pub mask: u32,
    /// `INHERIT_ONLY_ACE`: the entry is only for the children a directory's entries pass to.
    pub inherit_only: bool,
}

/// An object's owner and discretionary ACL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Security {
    /// The owner's SID, as `S-1-…`.
    pub owner: String,
    /// The DACL's entries in order, inherited ones included.
    pub aces: Vec<Ace>,
}

/// Memory Windows allocated with `LocalAlloc`, freed when dropped.
struct Local(*mut c_void);

impl Drop for Local {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: the pointer was returned by a function documented to allocate it with
            // `LocalAlloc` for the caller to free with `LocalFree`, and is freed once.
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

/// The owner and DACL of the file or directory at `path`, opened through symbolic links for
/// `READ_CONTROL` only, sharing every access so that an open file does not stop the read.
///
/// # Errors
/// The path cannot be opened (its kind is `NotFound` when it does not exist), or its security
/// cannot be read.
pub fn security_of_path(path: &Path) -> io::Result<Security> {
    let file = std::fs::OpenOptions::new()
        .access_mode(READ_CONTROL)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    security_of(&file)
}

/// The owner and DACL of the open file or directory `file`, which must have been opened with
/// `READ_CONTROL` (a read opens it so).
///
/// # Errors
/// Windows refuses the read, or the DACL holds an entry this module does not parse.
pub fn security_of(file: &File) -> io::Result<Security> {
    let mut owner: PSID = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: the handle is open for as long as `file` is borrowed; every out pointer is a valid
    // local; the group and SACL are not asked for, so their pointers may be null.
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle() as HANDLE,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 {
        #[allow(clippy::cast_possible_wrap)]
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    // `owner` and `dacl` point into the descriptor, which lives until this function returns.
    let _descriptor = Local(descriptor);
    if owner.is_null() {
        return Err(io::Error::other("the security descriptor names no owner"));
    }
    // SAFETY: `owner` points to a SID inside the live descriptor.
    let owner = unsafe { sid_string(owner) }?;
    let aces = if dacl.is_null() {
        vec![Ace {
            sid: EVERYONE_SID.to_owned(),
            allow: true,
            mask: GENERIC_ALL,
            inherit_only: false,
        }]
    } else {
        // SAFETY: `dacl` points to an ACL inside the live descriptor.
        unsafe { entries(dacl) }?
    };
    Ok(Security { owner, aces })
}

/// The entries of the ACL at `acl`.
///
/// # Safety
/// `acl` points to a valid ACL that outlives the call.
unsafe fn entries(acl: *const ACL) -> io::Result<Vec<Ace>> {
    // SAFETY: the caller's guarantee; the header is plain data.
    let count = unsafe { (*acl).AceCount };
    let mut aces = Vec::with_capacity(usize::from(count));
    for index in 0..u32::from(count) {
        let mut ace: *mut c_void = null_mut();
        // SAFETY: `index` is below the ACL's own count; `ace` receives a pointer into the ACL.
        if unsafe { GetAce(acl, index, &mut ace) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let base = ace.cast::<u8>().cast_const();
        // SAFETY: every ACE starts with an `ACE_HEADER`; read unaligned, as ACEs are packed.
        let header = unsafe { base.cast::<ACE_HEADER>().read_unaligned() };
        let size = usize::from(header.AceSize);
        let allow = match header.AceType {
            ACCESS_ALLOWED_ACE_TYPE
            | ACCESS_ALLOWED_CALLBACK_ACE_TYPE
            | ACCESS_ALLOWED_OBJECT_ACE_TYPE
            | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE => true,
            ACCESS_DENIED_ACE_TYPE
            | ACCESS_DENIED_CALLBACK_ACE_TYPE
            | ACCESS_DENIED_OBJECT_ACE_TYPE
            | ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE => false,
            other => {
                return Err(io::Error::other(format!(
                    "the DACL holds an entry of type {other:#x}, which is not read"
                )));
            }
        };
        let object = matches!(
            header.AceType,
            ACCESS_ALLOWED_OBJECT_ACE_TYPE
                | ACCESS_DENIED_OBJECT_ACE_TYPE
                | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE
                | ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE
        );
        // Header (4 bytes), then the mask (4); an object entry's flags (4) and GUIDs (16 each).
        let read_u32 = |offset: usize| -> io::Result<u32> {
            if offset + 4 > size {
                return Err(io::Error::other("an ACL entry is shorter than its type"));
            }
            // SAFETY: `offset + 4` is within the entry's own size.
            Ok(unsafe { base.add(offset).cast::<u32>().read_unaligned() })
        };
        let mask = read_u32(4)?;
        let mut sid_offset = 8;
        if object {
            let flags = read_u32(8)?;
            sid_offset = 12;
            if flags & ACE_OBJECT_TYPE_PRESENT != 0 {
                sid_offset += 16;
            }
            if flags & ACE_INHERITED_OBJECT_TYPE_PRESENT != 0 {
                sid_offset += 16;
            }
        }
        // The smallest SID is 8 bytes; the SID's own length must fit the entry too.
        if sid_offset + 8 > size {
            return Err(io::Error::other("an ACL entry is shorter than its SID"));
        }
        // SAFETY: `sid_offset` is within the entry.
        let sid = unsafe { base.add(sid_offset) }.cast_mut().cast::<c_void>();
        // SAFETY: `sid` points to at least 8 bytes of the entry; `IsValidSid` reads its header
        // and sub-authority count, and `GetLengthSid` is only asked of a valid SID.
        let fits = unsafe { IsValidSid(sid) } != 0
            && sid_offset + unsafe { GetLengthSid(sid) } as usize <= size;
        if !fits {
            return Err(io::Error::other("an ACL entry holds no valid SID"));
        }
        aces.push(Ace {
            // SAFETY: a valid SID within the entry.
            sid: unsafe { sid_string(sid) }?,
            allow,
            mask,
            inherit_only: u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0,
        });
    }
    Ok(aces)
}

/// The string form of the SID at `sid`.
///
/// # Safety
/// `sid` points to a valid SID.
unsafe fn sid_string(sid: PSID) -> io::Result<String> {
    let mut text: *mut u16 = null_mut();
    // SAFETY: the caller's guarantee; `text` receives a `LocalAlloc`ed, NUL-terminated string.
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let _text = Local(text.cast());
    let mut length = 0;
    // SAFETY: the string is NUL-terminated.
    while unsafe { *text.add(length) } != 0 {
        length += 1;
    }
    // SAFETY: `length` UTF-16 units precede the NUL.
    let units = unsafe { std::slice::from_raw_parts(text, length) };
    Ok(String::from_utf16_lossy(units))
}

/// The SID of the user the process runs as (its token's user, not its groups).
///
/// # Errors
/// The process's token cannot be opened or read.
pub fn current_user() -> io::Result<String> {
    let mut token: HANDLE = null_mut();
    // SAFETY: `GetCurrentProcess` is a pseudo-handle; `token` receives a handle to close.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a handle this process owns, closed once, when `token` drops.
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut needed = 0u32;
    // SAFETY: a size query: no buffer, and `needed` receives the size. It fails by design.
    unsafe {
        GetTokenInformation(
            token.as_raw_handle() as HANDLE,
            TokenUser,
            null_mut(),
            0,
            &mut needed,
        );
    }
    if needed == 0 {
        return Err(io::Error::last_os_error());
    }
    // `u64`s, so that the `TOKEN_USER` at its start is aligned.
    let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];
    // SAFETY: the buffer holds at least `needed` bytes.
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle() as HANDLE,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: Windows wrote a `TOKEN_USER` at the buffer's aligned start; its SID points into
    // the buffer, which lives until the string is made.
    let user = unsafe { buffer.as_ptr().cast::<TOKEN_USER>().read() };
    // SAFETY: as above.
    unsafe { sid_string(user.User.Sid) }
}

/// Whether `security` restricts a secret file's owner and DACL exclusively to `user_sid`,
/// `SYSTEM`, and `Administrators` (no allow ACE grants any access to any other SID).
#[must_use]
pub fn is_owner_only_secret(security: &Security, user_sid: &str) -> bool {
    let trusted = |sid: &str| sid == user_sid || sid == SYSTEM_SID || sid == ADMINISTRATORS_SID;
    if !trusted(&security.owner) {
        return false;
    }
    security
        .aces
        .iter()
        .all(|ace| !ace.allow || ace.mask == 0 || trusted(&ace.sid))
}

/// Open an existing directory at `path` WITHOUT following a reparse point / symlink, verify it is
/// a real directory, and return `(handle, (volume_serial, file_index))`.
///
/// # Errors
/// Returns `NotFound` if absent, `InvalidInput` if `path` is a reparse point or not a directory,
/// or the underlying OS error.
pub fn open_dir_no_reparse(path: &Path) -> io::Result<(File, (u64, u64))> {
    let file = std::fs::OpenOptions::new()
        .access_mode(READ_CONTROL)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let info = file_info_of(&file)?;
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path is a reparse point or not a directory",
        ));
    }
    let id = (
        u64::from(info.dwVolumeSerialNumber),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    );
    Ok((file, id))
}

/// Open an existing directory at `path` WITHOUT following a reparse point / symlink, requesting
/// `FILE_LIST_DIRECTORY | READ_CONTROL` and WITHOUT `FILE_SHARE_DELETE`. Because
/// `FILE_LIST_DIRECTORY` participates in Windows's `[MS-FSA]` sharing algorithm, omitting
/// `FILE_SHARE_DELETE` pins the directory object in the kernel so it cannot be deleted, renamed,
/// or swapped out for the entire lifetime of the returned [`File`] handle.
///
/// # Errors
/// Returns `NotFound` if absent, `InvalidInput` if `path` is a reparse point or not a directory,
/// or the underlying OS error.
pub fn open_pinned_dir_no_reparse(path: &Path) -> io::Result<File> {
    let file = std::fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY | READ_CONTROL)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let info = file_info_of(&file)?;
    if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path is a reparse point or not a directory",
        ));
    }
    Ok(file)
}

/// Resolve the canonical volume-GUID path (`\\?\Volume{...}\...`) of an already-opened directory
/// handle via `GetFinalPathNameByHandleW`.
///
/// # Errors
/// Returns the underlying OS error if the handle path cannot be resolved.
pub fn final_path_of_dir(dir: &File) -> io::Result<PathBuf> {
    let mut cap = 260usize;
    loop {
        let mut buf = vec![0u16; cap];
        // SAFETY: `dir` owns a live OS handle and `buf` has length `cap`.
        let written = unsafe {
            GetFinalPathNameByHandleW(
                dir.as_raw_handle() as HANDLE,
                buf.as_mut_ptr(),
                cap as u32,
                VOLUME_NAME_GUID,
            )
        } as usize;
        if written == 0 {
            return Err(io::Error::last_os_error());
        }
        if written < cap {
            buf.truncate(written);
            return Ok(PathBuf::from(OsString::from_wide(&buf)));
        }
        cap = written.saturating_add(1);
    }
}

/// Resolve a direct child filename inside a pinned open directory handle (`dir`), refusing path
/// separators, drive prefixes, and `..` components.
///
/// # Errors
/// Returns `InvalidInput` for non-single-component filenames or the underlying OS error.
pub fn child_path_in_dir(dir: &File, filename: &str) -> io::Result<PathBuf> {
    if filename.is_empty()
        || filename == "."
        || filename == ".."
        || filename.contains(['/', '\\', ':', '\0'])
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "child name must be a single plain filename",
        ));
    }
    Ok(final_path_of_dir(dir)?.join(filename))
}

/// Open a direct child subdirectory inside a pinned open parent directory handle WITHOUT following
/// reparse points and WITHOUT `FILE_SHARE_DELETE`.
///
/// # Errors
/// Returns `NotFound`, `InvalidInput`, or the underlying OS error.
pub fn open_pinned_subdir_in_dir(parent: &File, subdir: &str) -> io::Result<File> {
    let path = child_path_in_dir(parent, subdir)?;
    open_pinned_dir_no_reparse(&path)
}

/// Open an existing secret file inside a pinned open directory handle WITHOUT following reparse
/// points and verify it is a regular owner-only disk file.
///
/// # Errors
/// Returns `NotFound`, `InvalidInput`, `PermissionDenied`, or the underlying OS error.
pub fn open_regular_secret_in_dir(dir: &File, filename: &str) -> io::Result<File> {
    let path = child_path_in_dir(dir, filename)?;
    open_regular_secret_no_reparse(&path)
}

/// Atomically create a brand-new (`CREATE_NEW`) owner-only file inside a pinned open directory
/// handle with a protected (`D:P`) DACL.
///
/// # Errors
/// Returns `AlreadyExists`, `InvalidInput`, or the underlying OS error.
pub fn create_owner_only_file_in_dir(dir: &File, filename: &str) -> io::Result<File> {
    let path = child_path_in_dir(dir, filename)?;
    create_owner_only_file(&path)
}

/// Open an existing regular disk file at `path` WITHOUT following reparse points, validating on
/// the opened handle that it is a regular disk file (not a pipe, device, directory, or reparse
/// point). Unlike [`open_regular_secret_no_reparse`], does not require an owner-only secret DACL.
///
/// # Errors
/// Returns `NotFound` if absent, `InvalidInput` on reparse-point or non-regular file, or the
/// underlying OS error.
pub fn open_regular_file_no_reparse(path: &Path) -> io::Result<File> {
    let file = std::fs::OpenOptions::new()
        .access_mode(FILE_GENERIC_READ)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    // SAFETY: `file` owns a live OS handle for the duration of the call.
    if unsafe { GetFileType(file.as_raw_handle() as HANDLE) } != FILE_TYPE_DISK {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular disk file",
        ));
    }
    let info = file_info_of(&file)?;
    if info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path is a reparse point or directory",
        ));
    }
    Ok(file)
}

/// Open an existing secret file at `path` WITHOUT following reparse points, validating on the
/// opened handle that it is a regular disk file (not a pipe, device, directory, or reparse point)
/// whose owner and DACL restrict access exclusively to the current user, `SYSTEM`, and
/// `Administrators`.
///
/// # Errors
/// Returns `NotFound` if absent, `InvalidInput` / `PermissionDenied` on reparse-point, non-regular,
/// or overly permissive ACLs, or the underlying OS error.
pub fn open_regular_secret_no_reparse(path: &Path) -> io::Result<File> {
    let file = std::fs::OpenOptions::new()
        .access_mode(FILE_GENERIC_READ | READ_CONTROL)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    verify_regular_secret_handle(&file)?;
    Ok(file)
}

/// Verify on an open handle that `file` is a regular non-reparse disk file with an owner-only ACL.
///
/// # Errors
/// Returns `InvalidInput` / `PermissionDenied` or the underlying OS error.
pub fn verify_regular_secret_handle(file: &File) -> io::Result<()> {
    // SAFETY: `file` owns a live OS handle for the duration of the call.
    if unsafe { GetFileType(file.as_raw_handle() as HANDLE) } != FILE_TYPE_DISK {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular disk file",
        ));
    }
    let info = file_info_of(file)?;
    if info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path is a reparse point or directory",
        ));
    }
    let me = current_user()?;
    let sec = security_of(file)?;
    if !is_owner_only_secret(&sec, &me) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "secret file owner or DACL permits access beyond owner, SYSTEM, and Administrators",
        ));
    }
    Ok(())
}

/// Atomically create a brand-new (`CREATE_NEW`) file at `path` with a protected (`D:P`) DACL
/// granting access exclusively to `SYSTEM`, `Administrators`, and the current user (never
/// inheriting a wider parent-directory ACL).
///
/// # Errors
/// Returns `AlreadyExists` if `path` exists, or the underlying OS error.
pub fn create_owner_only_file(path: &Path) -> io::Result<File> {
    use std::os::windows::ffi::OsStrExt;
    let me = current_user()?;
    let sddl = format!("D:P(A;;FA;;;{SYSTEM_SID})(A;;FA;;;{ADMINISTRATORS_SID})(A;;FA;;;{me})");
    let mut sddl_w: Vec<u16> = sddl.encode_utf16().collect();
    sddl_w.push(0);
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: `sddl_w` is NUL-terminated UTF-16; `sd` receives a `LocalAlloc`ed descriptor.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_w.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let _sd_guard = Local(sd);
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd,
        bInheritHandle: 0,
    };
    let mut path_w: Vec<u16> = path.as_os_str().encode_wide().collect();
    path_w.push(0);
    // SAFETY: `path_w` is NUL-terminated UTF-16 and `sa` points to the live `sd` above.
    let handle = unsafe {
        CreateFileW(
            path_w.as_ptr(),
            FILE_GENERIC_WRITE | READ_CONTROL | WRITE_DAC,
            0,
            &sa,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `CreateFileW` succeeded and returned a fresh owned file handle.
    let owned = unsafe { OwnedHandle::from_raw_handle(handle.cast()) };
    Ok(File::from(owned))
}

fn file_info_of(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    // SAFETY: `file` owns a live OS handle and `info` is properly aligned writable storage.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, info.as_mut_ptr()) } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `GetFileInformationByHandle` succeeded and initialized `info`.
    Ok(unsafe { info.assume_init() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_file_is_owned_by_this_user_and_its_acl_is_read() {
        let me = current_user().unwrap();
        assert!(me.starts_with("S-1-5-"), "{me}");
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file");
        std::fs::write(&path, "x").unwrap();
        let security = security_of_path(&path).unwrap();
        // An elevated process's files may be owned by Administrators instead.
        assert!(
            security.owner == me || security.owner == ADMINISTRATORS_SID,
            "{security:?}"
        );
        assert!(!security.aces.is_empty(), "{security:?}");
        let opened = File::open(&path).unwrap();
        assert_eq!(security_of(&opened).unwrap(), security);
        let directory = security_of_path(temp.path()).unwrap();
        assert!(!directory.aces.is_empty(), "{directory:?}");
        let missing = security_of_path(&temp.path().join("missing")).unwrap_err();
        assert_eq!(missing.kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn an_explicit_grant_is_read_with_its_sid_and_mask() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("file");
        std::fs::write(&path, "x").unwrap();
        // BUILTIN\Users, read and execute; a deny entry for Guests.
        let status = std::process::Command::new("icacls")
            .arg(&path)
            .args(["/grant", "*S-1-5-32-545:(RX)", "/deny", "*S-1-5-32-546:(W)"])
            .output()
            .unwrap()
            .status;
        assert!(status.success());
        let security = security_of_path(&path).unwrap();
        let users = security
            .aces
            .iter()
            .find(|ace| ace.sid == "S-1-5-32-545")
            .unwrap();
        assert!(users.allow && !users.inherit_only);
        // FILE_GENERIC_READ | FILE_GENERIC_EXECUTE.
        assert_eq!(users.mask, 0x1200a9);
        let guests = security
            .aces
            .iter()
            .find(|ace| ace.sid == "S-1-5-32-546")
            .unwrap();
        assert!(!guests.allow);
        assert!(
            !is_owner_only_secret(&security, &current_user().unwrap()),
            "file with BUILTIN\\Users allow ACE must be rejected by is_owner_only_secret"
        );
    }

    #[test]
    fn create_owner_only_file_passes_strict_secret_check_and_pinned_dir_blocks_rename() {
        let temp = tempfile::tempdir().unwrap();
        let sub = temp.path().join("keys");
        let renamed = temp.path().join("keys-moved");
        std::fs::create_dir(&sub).unwrap();
        let dir = open_pinned_dir_no_reparse(&sub).unwrap();
        assert!(
            std::fs::rename(&sub, &renamed).is_err(),
            "pinned directory handle with FILE_LIST_DIRECTORY and no FILE_SHARE_DELETE must block rename"
        );
        let file = create_owner_only_file_in_dir(&dir, "owner-secret.key").unwrap();
        let me = current_user().unwrap();
        let sec = security_of(&file).unwrap();
        assert!(
            is_owner_only_secret(&sec, &me),
            "expected owner-only ACL: {sec:?}"
        );
        drop(file);
        let reopened = open_regular_secret_in_dir(&dir, "owner-secret.key").unwrap();
        verify_regular_secret_handle(&reopened).unwrap();
        drop(reopened);
        drop(dir);
        std::fs::rename(&sub, &renamed).unwrap();
    }
}
