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
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{
    ERROR_ALREADY_EXISTS, HANDLE, INVALID_HANDLE_VALUE, LocalFree,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo,
    SDDL_REVISION_1, SE_FILE_OBJECT, SetSecurityInfo,
};
use windows_sys::Win32::Security::{
    ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation, CONTAINER_INHERIT_ACE,
    DACL_SECURITY_INFORMATION, GetAce, GetAclInformation, GetLengthSid,
    GetSecurityDescriptorControl, GetSecurityDescriptorDacl, GetTokenInformation, INHERIT_ONLY_ACE,
    IsValidSid, NO_PROPAGATE_INHERIT_ACE, OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SE_DACL_PROTECTED,
    SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, CREATE_NEW, CreateDirectoryW, CreateFileW,
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ,
    FILE_GENERIC_WRITE, FILE_LIST_DIRECTORY, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FILE_TYPE_DISK, GetFileInformationByHandle, GetFileType, GetFinalPathNameByHandleW,
    READ_CONTROL, VOLUME_NAME_GUID, WRITE_DAC,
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
/// Regular files are opened without `FILE_FLAG_BACKUP_SEMANTICS` so that an elevated caller with
/// `SeBackupPrivilege` still observes DACL denials on `READ_CONTROL`; `FILE_FLAG_BACKUP_SEMANTICS`
/// is used only when retrying a `PermissionDenied` open on a directory (which Win32 `CreateFileW`
/// requires to open a directory handle).
///
/// # Errors
/// The path cannot be opened (its kind is `NotFound` when it does not exist), or its security
/// cannot be read.
pub fn security_of_path(path: &Path) -> io::Result<Security> {
    let open = |backup_semantics: bool| {
        let mut options = std::fs::OpenOptions::new();
        options
            .access_mode(READ_CONTROL)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
        if backup_semantics {
            options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        options.open(path)
    };
    let file = match open(false) {
        Ok(file) => file,
        Err(err)
            if err.kind() == io::ErrorKind::PermissionDenied
                && std::fs::metadata(path).is_ok_and(|meta| meta.is_dir()) =>
        {
            open(true)?
        }
        Err(err) => return Err(err),
    };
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
    // SAFETY: forwarded from caller's guarantee.
    Ok(unsafe { entries_with_flags(acl) }?
        .into_iter()
        .map(|(ace, _)| ace)
        .collect())
}

/// The entries of the ACL at `acl`, each paired with its raw `ACE_HEADER.AceFlags`.
///
/// # Safety
/// `acl` points to a valid ACL that outlives the call.
unsafe fn entries_with_flags(acl: *const ACL) -> io::Result<Vec<(Ace, u8)>> {
    if acl.is_null() {
        return Err(io::Error::other("ACL pointer is null"));
    }
    let mut info = ACL_SIZE_INFORMATION::default();
    let info_len =
        u32::try_from(std::mem::size_of::<ACL_SIZE_INFORMATION>()).map_err(io::Error::other)?;
    // SAFETY: `acl` is non-null and points to a valid ACL per the caller's guarantee; `info` is
    // writable storage of length `info_len`.
    if unsafe {
        GetAclInformation(
            acl,
            std::ptr::from_mut(&mut info).cast(),
            info_len,
            AclSizeInformation,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let count = info.AceCount;
    let capacity = usize::try_from(count).map_err(io::Error::other)?;
    let mut aces = Vec::with_capacity(capacity);
    for index in 0..count {
        let mut ace: *mut c_void = null_mut();
        // SAFETY: `index` is below the ACL's own count; `ace` receives a pointer into the ACL.
        if unsafe { GetAce(acl, index, &mut ace) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if ace.is_null() {
            return Err(io::Error::other("GetAce returned a null ACE pointer"));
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
        aces.push((
            Ace {
                // SAFETY: a valid SID within the entry.
                sid: unsafe { sid_string(sid) }?,
                allow,
                mask,
                inherit_only: u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0,
            },
            header.AceFlags,
        ));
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
/// a real directory, and return its handle. It returns no file identity: compare one with
/// [`crate::file_id::file_identity`], whose 128-bit id is unique on ReFS (#4588).
///
/// # Errors
/// Returns `NotFound` if absent, `InvalidInput` if `path` is a reparse point or not a directory,
/// or the underlying OS error.
pub fn open_dir_no_reparse(path: &Path) -> io::Result<File> {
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
    Ok(file)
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

fn wide_null(path: &Path) -> io::Result<Vec<u16>> {
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "path contains interior NUL",
        ));
    }
    wide.push(0);
    Ok(wide)
}

fn owner_only_sd(user_sid: &str, directory: bool) -> io::Result<Local> {
    let sddl = if directory {
        format!(
            "D:P(A;OICI;FA;;;{SYSTEM_SID})(A;OICI;FA;;;{ADMINISTRATORS_SID})(A;OICI;FA;;;{user_sid})"
        )
    } else {
        format!("D:P(A;;FA;;;{SYSTEM_SID})(A;;FA;;;{ADMINISTRATORS_SID})(A;;FA;;;{user_sid})")
    };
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
    Ok(Local(sd))
}

/// Atomically create a brand-new (`CREATE_NEW`) file at `path` with a protected (`D:P`) DACL
/// granting access exclusively to `SYSTEM`, `Administrators`, and the current user (never
/// inheriting a wider parent-directory ACL), using `share_mode` for `CreateFileW`.
fn create_owner_only_file_with_share(path: &Path, share_mode: u32) -> io::Result<File> {
    let me = current_user()?;
    let sd = owner_only_sd(&me, false)?;
    let sa = SECURITY_ATTRIBUTES {
        nLength: u32::try_from(std::mem::size_of::<SECURITY_ATTRIBUTES>())
            .map_err(io::Error::other)?,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    };
    let path_w = wide_null(path)?;
    // SAFETY: `path_w` is NUL-terminated UTF-16 and `sa` points to the live `sd` above.
    let handle = unsafe {
        CreateFileW(
            path_w.as_ptr(),
            FILE_GENERIC_WRITE | READ_CONTROL | WRITE_DAC,
            share_mode,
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

/// Atomically create a brand-new (`CREATE_NEW`) file at `path` with a protected (`D:P`) DACL
/// granting access exclusively to `SYSTEM`, `Administrators`, and the current user (never
/// inheriting a wider parent-directory ACL).
///
/// # Errors
/// Returns `AlreadyExists` if `path` exists, or the underlying OS error.
pub fn create_owner_only_file(path: &Path) -> io::Result<File> {
    create_owner_only_file_with_share(path, 0)
}

/// Atomically create a brand-new directory at `path` with a protected (`D:P`) owner-only
/// `(OI)(CI)` DACL granting access exclusively to `SYSTEM`, `Administrators`, and the current
/// user. Fails with `AlreadyExists` if `path` already exists.
///
/// # Errors
/// Returns `AlreadyExists` if `path` exists, `InvalidInput` on interior NULs, or the underlying
/// OS error.
pub fn create_owner_only_dir(path: &Path) -> io::Result<()> {
    let me = current_user()?;
    let sd = owner_only_sd(&me, true)?;
    let sa = SECURITY_ATTRIBUTES {
        nLength: u32::try_from(std::mem::size_of::<SECURITY_ATTRIBUTES>())
            .map_err(io::Error::other)?,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    };
    let path_w = wide_null(path)?;
    // SAFETY: `path_w` is NUL-terminated UTF-16 and `sa` points to the live `sd` above.
    if unsafe { CreateDirectoryW(path_w.as_ptr(), &sa) } != 0 {
        return Ok(());
    }
    let err = io::Error::last_os_error();
    #[allow(clippy::cast_possible_wrap)]
    if err.raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32) {
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, err));
    }
    Err(err)
}

/// Replace the DACL of an existing non-reparse file or directory at `path` with a protected
/// (`D:P`) owner-only DACL (`SYSTEM`, `Administrators`, and the current user) when its current
/// DACL is not already protected and canonical.
///
/// Refuses objects owned by an untrusted account (`PermissionDenied`) and reparse points
/// (`InvalidInput`). Directories receive `(OI)(CI)` full control so child files (such as SQLite
/// WAL/SHM sidecars and index segments) inherit the same owner-only ACL.
///
/// # Errors
/// Returns `InvalidInput` if `path` is a reparse point, `PermissionDenied` if owned by an
/// untrusted account, or the underlying OS error.
pub fn restrict_to_owner_only(path: &Path) -> io::Result<()> {
    restrict_object_to_owner_only(path, None)
}

/// Create directory `path` (and any missing parents) with a protected (`D:P`) owner-only `(OI)(CI)`
/// DACL, or narrow `path`'s DACL if it already exists.
///
/// # Errors
/// Returns `InvalidInput` if `path` exists and is a reparse point or not a directory,
/// `PermissionDenied` if owned by an untrusted account, or the underlying OS error.
pub fn ensure_owner_only_dir(path: &Path) -> io::Result<()> {
    if !path.exists() {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
            && !parent.exists()
        {
            std::fs::create_dir_all(parent)?;
        }
        match create_owner_only_dir(path) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(err),
        }
    }
    restrict_object_to_owner_only(path, Some(true))
}

/// Ensure direct child subdirectory `subdir` inside a pinned open directory handle (`parent`)
/// exists with a protected owner-only `(OI)(CI)` DACL, and return a pinned non-reparse handle to
/// it. Prevents an intermediate directory junction from redirecting ACL changes outside the
/// managed root.
///
/// # Errors
/// Returns `InvalidInput`, `PermissionDenied`, or the underlying OS error.
pub fn ensure_owner_only_subdir_in_dir(parent: &File, subdir: &str) -> io::Result<File> {
    let path = child_path_in_dir(parent, subdir)?;
    match create_owner_only_dir(&path) {
        Ok(()) => {}
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            restrict_object_to_owner_only(&path, Some(true))?;
        }
        Err(err) => return Err(err),
    }
    open_pinned_subdir_in_dir(parent, subdir)
}

/// Atomically create a brand-new (`CREATE_NEW`) owner-only file with full Windows sharing
/// (`FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE`), the creation path used by
/// [`ensure_owner_only_file`].
fn create_shared_owner_only_file(path: &Path) -> io::Result<File> {
    create_owner_only_file_with_share(path, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
}

/// Create `path` empty with a protected (`D:P`) owner-only DACL if missing, or narrow its DACL
/// without truncating if it already exists.
///
/// Creation uses full Windows file sharing (`FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE`),
/// matching [`restrict_to_owner_only`] and `std::fs::OpenOptions`, so concurrent same-user readers
/// (such as lock-free journal readers) do not observe `ERROR_SHARING_VIOLATION` (`os error 32`)
/// during initial file creation or rotation while the owner-only DACL is still applied atomically.
///
/// # Errors
/// Returns `InvalidInput` if `path` exists and is a directory or reparse point, `PermissionDenied`
/// if owned by an untrusted account, or the underlying OS error.
pub fn ensure_owner_only_file(path: &Path) -> io::Result<()> {
    match create_shared_owner_only_file(path) {
        Ok(file) => {
            drop(file);
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            restrict_object_to_owner_only(path, Some(false))
        }
        Err(err) => Err(err),
    }
}

/// Inspect `file`'s owner, `SE_DACL_PROTECTED` control flag, and DACL entries. Returns
/// `(owner_trusted, already_canonical)`.
fn check_owner_and_dacl(file: &File, me: &str, is_dir: bool) -> io::Result<(bool, bool)> {
    let mut owner: PSID = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: `file` owns a live handle opened with `READ_CONTROL`; every out pointer is valid.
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
    let _descriptor = Local(descriptor);
    if owner.is_null() {
        return Err(io::Error::other("the security descriptor names no owner"));
    }
    // SAFETY: `owner` points to a SID inside the live descriptor.
    let owner_sid = unsafe { sid_string(owner) }?;
    let trusted = |sid: &str| sid == me || sid == SYSTEM_SID || sid == ADMINISTRATORS_SID;
    let owner_trusted = trusted(&owner_sid);
    if !owner_trusted {
        return Ok((false, false));
    }
    let mut control = 0u16;
    let mut revision = 0u32;
    // SAFETY: `descriptor` is a valid security descriptor for the lifetime of `_descriptor`.
    if unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let dacl_protected = (control & SE_DACL_PROTECTED) != 0;
    if !dacl_protected || dacl.is_null() {
        return Ok((true, false));
    }
    // SAFETY: `dacl` points to an ACL inside the live descriptor.
    let aces = unsafe { entries_with_flags(dacl) }?;
    let all_trusted = aces
        .iter()
        .all(|(ace, _)| !ace.allow || ace.mask == 0 || trusted(&ace.sid));
    if !all_trusted {
        return Ok((true, false));
    }
    if is_dir {
        let inherit_bits = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
        let inherit_mask = inherit_bits | NO_PROPAGATE_INHERIT_ACE;
        let has_oici = |sid: &str| {
            aces.iter().any(|(ace, flags)| {
                ace.allow
                    && !ace.inherit_only
                    && ace.mask != 0
                    && ace.sid == sid
                    && (u32::from(*flags) & inherit_mask) == inherit_bits
            })
        };
        if !(has_oici(me) && has_oici(SYSTEM_SID) && has_oici(ADMINISTRATORS_SID)) {
            return Ok((true, false));
        }
    }
    Ok((true, true))
}

fn restrict_object_to_owner_only(path: &Path, expected_dir: Option<bool>) -> io::Result<()> {
    let check_kind = |info: &BY_HANDLE_FILE_INFORMATION| -> io::Result<bool> {
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "refusing to narrow ACL of a reparse point",
            ));
        }
        let is_dir = info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
        if let Some(want_dir) = expected_dir
            && is_dir != want_dir
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                if want_dir {
                    "path is not a directory"
                } else {
                    "path is a directory, not a regular file"
                },
            ));
        }
        Ok(is_dir)
    };

    let probe = std::fs::OpenOptions::new()
        .access_mode(READ_CONTROL)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let is_dir = check_kind(&file_info_of(&probe)?)?;
    let me = current_user()?;
    let (owner_trusted, already_canonical) = check_owner_and_dacl(&probe, &me, is_dir)?;
    if !owner_trusted {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "refusing to narrow ACL of an object owned by an untrusted account",
        ));
    }
    if already_canonical {
        return Ok(());
    }
    drop(probe);

    let handle = std::fs::OpenOptions::new()
        .access_mode(READ_CONTROL | WRITE_DAC)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let is_dir = check_kind(&file_info_of(&handle)?)?;
    // Re-verify owner on the actual WRITE_DAC handle before modifying the DACL so an untrusted
    // owner cannot retain WRITE_DAC authority behind an apparent success.
    let (owner_trusted, already_canonical) = check_owner_and_dacl(&handle, &me, is_dir)?;
    if !owner_trusted {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "refusing to narrow ACL of an object owned by an untrusted account",
        ));
    }
    if already_canonical {
        return Ok(());
    }
    let sd = owner_only_sd(&me, is_dir)?;
    let mut present = 0i32;
    let mut dacl: *mut ACL = null_mut();
    let mut defaulted = 0i32;
    // SAFETY: `sd.0` is a valid security descriptor returned by
    // `ConvertStringSecurityDescriptorToSecurityDescriptorW` and outlives the `SetSecurityInfo`
    // call below.
    if unsafe { GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if present == 0 || dacl.is_null() {
        return Err(io::Error::other(
            "owner-only security descriptor contains no DACL",
        ));
    }
    // SAFETY: `handle` owns a live OS handle opened with `WRITE_DAC`, and `dacl` points into the
    // live security descriptor `sd`.
    let status = unsafe {
        SetSecurityInfo(
            handle.as_raw_handle() as HANDLE,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            dacl,
            null_mut(),
        )
    };
    if status != 0 {
        #[allow(clippy::cast_possible_wrap)]
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    Ok(())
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

    #[test]
    fn ensure_owner_only_dir_and_file_block_inherited_users_ace_and_narrow_existing() {
        let parent = tempfile::tempdir().unwrap();
        let status = std::process::Command::new("icacls")
            .arg(parent.path())
            .args(["/grant", "*S-1-5-32-545:(OI)(CI)(RX)"])
            .output()
            .unwrap()
            .status;
        assert!(status.success());

        let me = current_user().unwrap();
        // A plain file inherits BUILTIN\Users read access from the widened parent.
        let inherited = parent.path().join("inherited.txt");
        std::fs::write(&inherited, "x").unwrap();
        assert!(!is_owner_only_secret(
            &security_of_path(&inherited).unwrap(),
            &me
        ));

        // `ensure_owner_only_dir` creates a protected (OI)(CI) directory whose children inherit
        // only owner/SYSTEM/Administrators access (protecting SQLite WAL/SHM sidecars too).
        let private_dir = parent.path().join("store");
        ensure_owner_only_dir(&private_dir).unwrap();
        assert!(is_owner_only_secret(
            &security_of_path(&private_dir).unwrap(),
            &me
        ));
        let sidecar = private_dir.join("memory.sqlite3-wal");
        std::fs::write(&sidecar, "wal").unwrap();
        assert!(
            is_owner_only_secret(&security_of_path(&sidecar).unwrap(), &me),
            "sidecar created inside private dir must inherit owner-only ACL"
        );

        // `ensure_owner_only_file` creates a protected file directly under the widened parent.
        let private_file = parent.path().join("secret.key");
        ensure_owner_only_file(&private_file).unwrap();
        assert!(is_owner_only_secret(
            &security_of_path(&private_file).unwrap(),
            &me
        ));

        // Widening an existing file is undone by `restrict_to_owner_only` / `ensure_owner_only_file`.
        let status = std::process::Command::new("icacls")
            .arg(&private_file)
            .args(["/grant", "*S-1-5-32-545:(R)"])
            .output()
            .unwrap()
            .status;
        assert!(status.success());
        assert!(!is_owner_only_secret(
            &security_of_path(&private_file).unwrap(),
            &me
        ));
        restrict_to_owner_only(&private_file).unwrap();
        assert!(is_owner_only_secret(
            &security_of_path(&private_file).unwrap(),
            &me
        ));

        // An existing directory with an unprotected inherited DACL is upgraded to protected
        // (SE_DACL_PROTECTED) so a later parent grant cannot propagate into it.
        let upgrade_root = tempfile::tempdir().unwrap();
        let existing_dir = upgrade_root.path().join("existing-store");
        std::fs::create_dir(&existing_dir).unwrap();
        ensure_owner_only_dir(&existing_dir).unwrap();
        let widen_root = std::process::Command::new("icacls")
            .arg(upgrade_root.path())
            .args(["/grant", "*S-1-5-32-545:(OI)(CI)(RX)"])
            .output()
            .unwrap()
            .status;
        assert!(widen_root.success());
        assert!(
            is_owner_only_secret(&security_of_path(&existing_dir).unwrap(), &me),
            "protected existing dir must resist subsequent parent grants"
        );

        // `create_owner_only_dir` creates atomically and refuses an existing directory.
        let atomic_dir = parent.path().join("atomic-dir");
        create_owner_only_dir(&atomic_dir).unwrap();
        assert!(is_owner_only_secret(
            &security_of_path(&atomic_dir).unwrap(),
            &me
        ));
        assert_eq!(
            create_owner_only_dir(&atomic_dir).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );

        // `create_owner_only_file` keeps exclusive sharing (`dwShareMode = 0`), while the
        // creation path used by `ensure_owner_only_file` shares reads/writes/deletes while still
        // applying the owner-only DACL atomically.
        let exclusive_path = parent.path().join("exclusive.key");
        let exclusive = create_owner_only_file(&exclusive_path).unwrap();
        assert_eq!(
            File::open(&exclusive_path).unwrap_err().raw_os_error(),
            Some(32),
            "create_owner_only_file must remain exclusive while held"
        );
        drop(exclusive);

        let shared_path = parent.path().join("shared.jsonl");
        let shared = create_shared_owner_only_file(&shared_path).unwrap();
        assert!(is_owner_only_secret(&security_of(&shared).unwrap(), &me));
        let concurrent_reader = File::open(&shared_path).unwrap();
        drop(concurrent_reader);
        drop(shared);
    }
}
