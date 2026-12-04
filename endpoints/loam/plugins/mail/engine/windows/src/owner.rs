//! The access list, through the Windows calls that set and read it.
#![allow(unsafe_code)]

use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io;
use std::mem::{offset_of, size_of};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{
    ERROR_SUCCESS, HANDLE, INVALID_HANDLE_VALUE, LocalFree, WIN32_ERROR,
};
use windows_sys::Win32::Security::Authorization::{
    GetSecurityInfo, SE_FILE_OBJECT, SetSecurityInfo,
};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACE_FLAGS, ACE_HEADER, ACL, ACL_REVISION, AddAccessAllowedAceEx,
    CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetLengthSid,
    GetSecurityDescriptorControl, GetTokenInformation, INHERIT_ONLY_ACE, InitializeAcl,
    InitializeSecurityDescriptor, IsValidAcl, IsValidSid, NO_PROPAGATE_INHERIT_ACE,
    OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
    PSECURITY_DESCRIPTOR, PSID, SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR,
    SetSecurityDescriptorControl, SetSecurityDescriptorDacl, SetSecurityDescriptorOwner,
    TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
    CREATE_NEW, CreateDirectoryW, CreateFileW, FILE_ACCESS_RIGHTS, FILE_ALL_ACCESS,
    FILE_ATTRIBUTE_NORMAL, FILE_DELETE_CHILD, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_LIST_DIRECTORY,
    FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, READ_CONTROL,
    WRITE_DAC, WRITE_OWNER,
};
use windows_sys::Win32::System::SystemServices::{
    ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE, SECURITY_DESCRIPTOR_REVISION,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// What a directory's entry says so that what is made in it later, by any
/// library, has the same access list.
const INHERITED: ACE_FLAGS = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;

/// What a directory's entry grants while what it holds is being closed: all
/// the work needs, and less than a finished directory's.
const CLOSING: FILE_ACCESS_RIGHTS = FILE_ALL_ACCESS & !FILE_DELETE_CHILD;

/// The fixed part of an identifier: its revision, count and authority.
const SID_HEADER: usize = 8;

/// From this many UTF-16 units, a path is given in its `\\?\` form: a plain
/// one may hold 248 for a directory and 260 for a file.
const LONG: usize = 240;

/// Creates a new file, open for reading and writing, that is owner-only
/// before it can hold a byte.
///
/// # Errors
/// [`io::ErrorKind::AlreadyExists`] when anything is at `path`, a link
/// included; [`io::ErrorKind::Unsupported`] when its file system keeps no
/// access lists, and then the empty file is removed again.
pub fn create_file(path: &Path) -> io::Result<File> {
    let name = wide(path)?;
    let user = User::current()?;
    let handle = with_attributes(&user, 0, |attributes| {
        // SAFETY: `name` ends in NUL, and it and `attributes` live through the call.
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                attributes,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(handle)
    })?;
    // SAFETY: the call above made `handle`, and nothing else owns it.
    let file = unsafe { File::from_raw_handle(handle) };
    // A file system without access lists takes the one given and drops it.
    let kept = Found::of(&file).and_then(|found| found.only(&user, false));
    if !matches!(kept, Ok(true)) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(kept.err().unwrap_or_else(not_kept));
    }
    Ok(file)
}

/// Creates a directory that is owner-only, and so is whatever is made in it
/// without an access list of its own. Its parent must exist.
///
/// # Errors
/// [`io::ErrorKind::AlreadyExists`] when anything is at `path`;
/// [`io::ErrorKind::Unsupported`] when its file system keeps no access
/// lists, and then the empty directory is removed again.
pub fn create_dir(path: &Path) -> io::Result<()> {
    let name = wide(path)?;
    let user = User::current()?;
    with_attributes(&user, INHERITED, |attributes| {
        // SAFETY: `name` ends in NUL, and it and `attributes` live through the call.
        if unsafe { CreateDirectoryW(name.as_ptr(), attributes) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    })?;
    let kept = is_owner_only(path);
    if !matches!(kept, Ok(true)) {
        let _ = std::fs::remove_dir(path);
        return Err(kept.err().unwrap_or_else(not_kept));
    }
    Ok(())
}

/// Makes the file or directory at `path` owner-only when it is not, and with
/// a directory everything in it, whatever access lists that has. Links in it
/// are left alone, and so is what they name. One that is already owner-only
/// is left as it is, without a look inside.
///
/// # Errors
/// When `path` is a link, when this user may not change an access list or may
/// not list a directory, even one of their own, or when the file system keeps
/// no access lists.
pub fn restrict(path: &Path) -> io::Result<()> {
    restrict_for(&User::current()?, path)
}

fn restrict_for(user: &User, path: &Path) -> io::Result<()> {
    let (file, directory) = open_to_restrict(path).map_err(|error| at(path, &error))?;
    if Found::of(&file)?.only(user, directory)? {
        return Ok(());
    }
    if directory {
        // Closed to others first, with an entry `only` does not take for a
        // finished directory's: a stop before the end is gone on from next time.
        close(&file, user, CLOSING, INHERITED).map_err(|error| at(path, &error))?;
        for entry in std::fs::read_dir(path)? {
            let entry = entry?;
            if entry.file_type()?.is_symlink() {
                continue;
            }
            match restrict_for(user, &entry.path()) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                restricted => restricted?,
            }
        }
    }
    let flags = if directory { INHERITED } else { 0 };
    close(&file, user, FILE_ALL_ACCESS, flags).map_err(|error| at(path, &error))?;
    if Found::of(&file)?.only(user, directory)? {
        Ok(())
    } else {
        Err(not_kept())
    }
}

/// Whether the file or directory at `path` is owner-only. For a directory,
/// so must be whatever is made in it.
///
/// # Errors
/// When `path` is a link, or its access list cannot be read.
pub fn is_owner_only(path: &Path) -> io::Result<bool> {
    let (file, directory) = open(path, READ_CONTROL)?;
    Found::of(&file)?.only(&User::current()?, directory)
}

/// Opens what is at `path` itself, so that what is read of it and what is
/// changed are one object's, and says whether it is a directory. A link is refused.
fn open(path: &Path, access: FILE_ACCESS_RIGHTS) -> io::Result<(File, bool)> {
    // A directory is held to its name while it is open, so that a walk of it
    // by name stays in it. Windows heeds what a handle does not share only
    // when the handle may read, so it may. A file may be renamed and removed.
    let directory = std::fs::symlink_metadata(path)?.is_dir();
    let (access, share) = if directory {
        (
            access | FILE_LIST_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
        )
    } else {
        (
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        )
    };
    let file = OpenOptions::new()
        .access_mode(access | FILE_READ_ATTRIBUTES)
        .share_mode(share)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let kind = file.metadata()?.file_type();
    if kind.is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "it is a link, and only a file or directory itself can be made private",
        ));
    }
    if kind.is_dir() != directory {
        return Err(io::Error::other(
            "it was replaced while it was being opened",
        ));
    }
    Ok((file, directory))
}

/// [`open`], to change the access list, and the owner where that is allowed:
/// what this user already owns needs no such right.
fn open_to_restrict(path: &Path) -> io::Result<(File, bool)> {
    match open(path, READ_CONTROL | WRITE_DAC | WRITE_OWNER) {
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            open(path, READ_CONTROL | WRITE_DAC)
        }
        opened => opened,
    }
}

/// Gives `file` to `user` with an access list of one entry, and takes what it inherited.
fn close(file: &File, user: &User, access: FILE_ACCESS_RIGHTS, flags: ACE_FLAGS) -> io::Result<()> {
    if !Found::of(file)?.owned_by(user) {
        // SAFETY: `file` is open, and the user's identifier lives through the call.
        check(unsafe {
            SetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                user.sid(),
                null_mut(),
                null(),
                null(),
            )
        })?;
    }
    let acl = access_list(user, access, flags)?;
    // SAFETY: `file` is open, and `acl` is a valid access list that lives through the call.
    check(unsafe {
        SetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            acl.as_ptr().cast(),
            null(),
        )
    })
}

/// `error` with the path it is about, of the same kind.
fn at(path: &Path, error: &io::Error) -> io::Error {
    io::Error::new(error.kind(), format!("{}: {error}", path.display()))
}

fn not_kept() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "this drive does not keep an owner-only access list; use one that does, such as an NTFS drive",
    )
}

fn check(status: WIN32_ERROR) -> io::Result<()> {
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(status.cast_signed()))
    }
}

/// `path` as Windows takes it, ending in NUL.
fn wide(path: &Path) -> io::Result<Vec<u16>> {
    let mut name: Vec<u16> = path.as_os_str().encode_wide().collect();
    if name.len() >= LONG
        && let (Some(parent), Some(last)) = (path.parent(), path.file_name())
    {
        name = std::fs::canonicalize(parent)?
            .join(last)
            .as_os_str()
            .encode_wide()
            .collect();
    }
    if name.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the path holds a NUL",
        ));
    }
    name.push(0);
    Ok(name)
}

/// The user this process runs as: a `TOKEN_USER` and the identifier it
/// points to, in one buffer, of `u64` so that it is aligned.
struct User(Vec<u64>);

impl User {
    fn current() -> io::Result<Self> {
        let mut token: HANDLE = null_mut();
        // SAFETY: the process's own handle is always valid, and `token` is written on success.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the call above opened `token`, and nothing else closes it.
        let token = unsafe { OwnedHandle::from_raw_handle(token) };
        let mut needed = 0;
        // SAFETY: a null buffer of no bytes asks how many are needed.
        unsafe {
            GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut needed);
        }
        if (needed as usize) < size_of::<TOKEN_USER>() {
            return Err(io::Error::last_os_error());
        }
        let mut buffer = vec![0_u64; (needed as usize).div_ceil(size_of::<u64>())];
        // SAFETY: `buffer` is aligned for a `TOKEN_USER` and may hold `needed` bytes.
        let read = unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        };
        if read == 0 {
            return Err(io::Error::last_os_error());
        }
        let user = Self(buffer);
        // SAFETY: the identifier is in the buffer the call filled.
        if user.sid().is_null() || unsafe { IsValidSid(user.sid()) } == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(user)
    }

    fn sid(&self) -> PSID {
        // SAFETY: the buffer starts with the `TOKEN_USER` that `current` read.
        unsafe { (*self.0.as_ptr().cast::<TOKEN_USER>()).User.Sid }
    }
}

/// An access list with one entry: `access`, for `user`.
fn access_list(user: &User, access: FILE_ACCESS_RIGHTS, flags: ACE_FLAGS) -> io::Result<Vec<u64>> {
    // SAFETY: `User` holds a valid identifier.
    let sid_length = unsafe { GetLengthSid(user.sid()) } as usize;
    let size = size_of::<ACL>() + offset_of!(ACCESS_ALLOWED_ACE, SidStart) + sid_length;
    // Of `u64`, so that it is aligned; its length is a multiple of four, as an access list's must be.
    let mut acl = vec![0_u64; size.div_ceil(size_of::<u64>())];
    let length = u32::try_from(acl.len() * size_of::<u64>()).map_err(io::Error::other)?;
    let start = acl.as_mut_ptr().cast::<ACL>();
    // SAFETY: `start` may hold `length` bytes, and the identifier is valid.
    let built = unsafe {
        InitializeAcl(start, length, ACL_REVISION) != 0
            && AddAccessAllowedAceEx(start, ACL_REVISION, flags, access, user.sid()) != 0
    };
    if built {
        Ok(acl)
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Runs `create` with the security attributes of something owner-only.
fn with_attributes<T>(
    user: &User,
    flags: ACE_FLAGS,
    create: impl FnOnce(*const SECURITY_ATTRIBUTES) -> io::Result<T>,
) -> io::Result<T> {
    let acl = access_list(user, FILE_ALL_ACCESS, flags)?;
    let mut descriptor = SECURITY_DESCRIPTOR::default();
    let start: PSECURITY_DESCRIPTOR = (&raw mut descriptor).cast();
    // SAFETY: `descriptor` is writable, and the identifier and `acl` it then
    // points to are valid and outlive it.
    let built = unsafe {
        InitializeSecurityDescriptor(start, SECURITY_DESCRIPTOR_REVISION) != 0
            && SetSecurityDescriptorOwner(start, user.sid(), 0) != 0
            && SetSecurityDescriptorDacl(start, 1, acl.as_ptr().cast(), 0) != 0
            && SetSecurityDescriptorControl(start, SE_DACL_PROTECTED, SE_DACL_PROTECTED) != 0
    };
    if !built {
        return Err(io::Error::last_os_error());
    }
    create(&SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: start,
        bInheritHandle: 0,
    })
}

/// The owner and access list something has. The pointers are into
/// `descriptor`, which Windows allocated.
struct Found {
    descriptor: PSECURITY_DESCRIPTOR,
    owner: PSID,
    acl: *mut ACL,
}

impl Drop for Found {
    fn drop(&mut self) {
        // SAFETY: Windows allocated `descriptor` for us, and this frees it once.
        unsafe { LocalFree(self.descriptor) };
    }
}

impl Found {
    const EMPTY: Self = Self {
        descriptor: null_mut(),
        owner: null_mut(),
        acl: null_mut(),
    };

    fn of(file: &File) -> io::Result<Self> {
        let mut found = Self::EMPTY;
        // SAFETY: `file` is open, and each place written to is `found`'s own.
        check(unsafe {
            GetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut found.owner,
                null_mut(),
                &mut found.acl,
                null_mut(),
                &mut found.descriptor,
            )
        })?;
        Ok(found)
    }

    fn owned_by(&self, user: &User) -> bool {
        // SAFETY: a non-null `owner` points into the live descriptor, and `User` holds a valid identifier.
        !self.owner.is_null()
            && unsafe { IsValidSid(self.owner) != 0 && EqualSid(self.owner, user.sid()) != 0 }
    }

    /// Whether the access list takes nothing from the directory above, now or later.
    fn protected(&self) -> io::Result<bool> {
        let (mut control, mut revision) = (0, 0);
        // SAFETY: the descriptor is live, and both places written to are this call's own.
        if unsafe { GetSecurityDescriptorControl(self.descriptor, &mut control, &mut revision) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(control & SE_DACL_PROTECTED != 0)
    }

    /// Whether `user` owns it and nobody else is granted anything. For a
    /// `directory`, also whether that holds for all that is ever made in it:
    /// it inherits nothing, and `user` has an entry that goes all the way
    /// down, since without one Windows gives a new file its own default.
    /// An entry of any kind not known here counts as a grant to someone.
    fn only(&self, user: &User, directory: bool) -> io::Result<bool> {
        let acl = self.acl;
        // With no access list at all, everyone has everything.
        // SAFETY: a non-null `acl` points into the live descriptor.
        if !self.owned_by(user) || acl.is_null() || unsafe { IsValidAcl(acl) } == 0 {
            return Ok(false);
        }
        if directory && !self.protected()? {
            return Ok(false);
        }
        let mut granted = false;
        let mut inherited = 0;
        // SAFETY: as above.
        let count = unsafe { (*acl).AceCount };
        for index in 0..u32::from(count) {
            let mut entry: *mut c_void = null_mut();
            // SAFETY: `index` is below the list's count, and `entry` is written on success.
            let found = unsafe { GetAce(acl, index, &mut entry) } != 0;
            // A local of its own, which nothing writes to after the check.
            let entry = entry;
            if !found || entry.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: every entry of a valid list starts with a header.
            let header = unsafe { entry.cast::<ACE_HEADER>().read() };
            match u32::from(header.AceType) {
                ACCESS_DENIED_ACE_TYPE => {}
                ACCESS_ALLOWED_ACE_TYPE => {
                    let size = usize::from(header.AceSize);
                    // `IsValidAcl` does not say that the identifier is within its entry.
                    if size < offset_of!(ACCESS_ALLOWED_ACE, SidStart) + SID_HEADER {
                        return Ok(false);
                    }
                    let entry = entry.cast::<ACCESS_ALLOWED_ACE>();
                    // SAFETY: the entry has at least its mask and the identifier's fixed part, which
                    // holds the count its length is taken from.
                    let (access, sid, length) = unsafe {
                        let sid: PSID = (&raw mut (*entry).SidStart).cast();
                        ((*entry).Mask, sid, GetLengthSid(sid) as usize)
                    };
                    if size < offset_of!(ACCESS_ALLOWED_ACE, SidStart) + length {
                        return Ok(false);
                    }
                    // SAFETY: the whole identifier is within the entry, and `User` holds a valid one.
                    if unsafe { IsValidSid(sid) == 0 || EqualSid(sid, user.sid()) == 0 } {
                        return Ok(false);
                    }
                    let flags = ACE_FLAGS::from(header.AceFlags);
                    granted |= flags & INHERIT_ONLY_ACE == 0;
                    if flags & NO_PROPAGATE_INHERIT_ACE == 0 && access == FILE_ALL_ACCESS {
                        inherited |= flags & INHERITED;
                    }
                }
                _ => return Ok(false),
            }
        }
        Ok(granted && (!directory || inherited == INHERITED))
    }
}

#[cfg(test)]
mod tests {
    use std::io::{ErrorKind, Read, Seek, Write};
    use std::path::{Path, PathBuf};

    use super::{
        CLOSING, INHERITED, User, close, create_dir, create_file, is_owner_only, open_to_restrict,
        restrict,
    };

    const EVERYONE: &str = "*S-1-1-0";

    /// Windows' own tool, so that nothing here is judged by the code it tests alone.
    fn icacls(path: &Path, arguments: &[&str]) -> String {
        let root = std::env::var_os("SystemRoot").expect("SystemRoot");
        let output = std::process::Command::new(PathBuf::from(root).join("System32/icacls.exe"))
            .arg(path)
            .args(arguments)
            .output()
            .expect("icacls runs");
        assert!(output.status.success(), "icacls {arguments:?}: {output:?}");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    /// How many entries the access list at `path` has, as `icacls` shows it:
    /// one a line, up to the empty line before its summary.
    fn entries(path: &Path) -> usize {
        icacls(path, &[])
            .lines()
            .take_while(|line| !line.trim().is_empty())
            .count()
    }

    /// A directory everyone may use, and so may what is made in it.
    fn open_directory() -> tempfile::TempDir {
        let directory = tempfile::tempdir().expect("a temporary directory");
        icacls(
            directory.path(),
            &["/grant", &format!("{EVERYONE}:(OI)(CI)F")],
        );
        directory
    }

    #[test]
    fn a_new_file_is_its_owners_alone_in_a_directory_open_to_everyone() {
        let directory = open_directory();
        let plain = directory.path().join("plain");
        std::fs::write(&plain, "x").expect("a plain file");
        assert!(!is_owner_only(&plain).expect("its list"));

        let path = directory.path().join("private");
        let mut file = create_file(&path).expect("a private file");
        assert!(is_owner_only(&path).expect("its list"));
        assert_eq!(entries(&path), 1, "{}", icacls(&path, &[]));
        // It is open for both, as the engine's callers use it.
        file.write_all(b"secret").expect("it is written");
        file.rewind().expect("it is rewound");
        let mut read = String::new();
        file.read_to_string(&mut read).expect("it is read");
        assert_eq!(read, "secret");
        // It can be replaced and removed while it is open, as a file `std` opens can.
        std::fs::rename(&path, directory.path().join("moved")).expect("it is moved");
    }

    #[test]
    fn a_new_file_refuses_a_name_that_is_taken() {
        let directory = open_directory();
        let path = directory.path().join("taken");
        std::fs::write(&path, "mine").expect("a file");
        let refused = create_file(&path).expect_err("it is refused");
        assert_eq!(refused.kind(), ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(&path).expect("the file"), "mine");
        assert!(
            !is_owner_only(&path).expect("its list"),
            "it is left as it was"
        );
    }

    #[test]
    fn what_is_made_in_a_new_directory_is_its_owners_alone() {
        let parent = open_directory();
        let path = parent.path().join("private");
        create_dir(&path).expect("a private directory");
        assert!(is_owner_only(&path).expect("its list"));
        assert_eq!(entries(&path), 1, "{}", icacls(&path, &[]));
        // As SQLite and the index make theirs: with no access list given.
        std::fs::create_dir(path.join("inner")).expect("a directory in it");
        std::fs::write(path.join("inner/file"), "x").expect("a file in that");
        for inner in ["inner", "inner/file"] {
            assert_eq!(entries(&path.join(inner)), 1, "{inner}");
            assert!(
                !icacls(&path.join(inner), &[]).contains("Everyone"),
                "{inner}"
            );
        }
        let again = create_dir(&path).expect_err("it is refused");
        assert_eq!(again.kind(), ErrorKind::AlreadyExists);
        let orphan = create_dir(&parent.path().join("no/such")).expect_err("it has no parent");
        assert_eq!(orphan.kind(), ErrorKind::NotFound);
    }

    #[test]
    fn restricting_a_directory_closes_it_and_what_it_holds() {
        let directory = open_directory();
        let inner = directory.path().join("inner");
        std::fs::create_dir(&inner).expect("a directory in it");
        let file = inner.join("file");
        std::fs::write(&file, "x").expect("a file in that");
        assert!(icacls(&file, &[]).contains("Everyone"));
        assert!(!is_owner_only(directory.path()).expect("its list"));

        restrict(directory.path()).expect("it is restricted");
        assert!(is_owner_only(directory.path()).expect("its list"));
        for path in [directory.path(), &inner, &file] {
            assert_eq!(entries(path), 1, "{}", icacls(path, &[]));
        }
        assert_eq!(
            std::fs::read_to_string(&file).expect("it is still read"),
            "x"
        );
        restrict(directory.path()).expect("again changes nothing");
    }

    /// Windows lets a user open a file by its name below a directory they
    /// may not list, so closing the directory alone would not close these.
    #[test]
    fn restricting_a_directory_closes_what_was_opened_by_hand_in_it() {
        let parent = tempfile::tempdir().expect("a temporary directory");
        let home = parent.path().join("home");
        create_dir(&home).expect("a private directory");
        let inner = home.join("inner");
        create_dir(&inner).expect("a directory in it");
        let file = inner.join("file");
        drop(create_file(&file).expect("a file in that"));
        for path in [&home, &inner, &file] {
            icacls(path, &["/grant", &format!("{EVERYONE}:R")]);
        }
        restrict(&home).expect("it is restricted");
        for path in [&home, &inner, &file] {
            assert!(is_owner_only(path).expect("its list"));
            assert_eq!(entries(path), 1, "{}", icacls(path, &[]));
        }
    }

    #[test]
    fn restricting_goes_on_where_a_stop_left_it() {
        let parent = tempfile::tempdir().expect("a temporary directory");
        let home = parent.path().join("home");
        create_dir(&home).expect("a private directory");
        let file = home.join("file");
        drop(create_file(&file).expect("a file in it"));
        icacls(&file, &["/grant", &format!("{EVERYONE}:R")]);
        // As a stop leaves it: the directory is closed and its file not yet.
        let (open, _) = open_to_restrict(&home).expect("it is opened");
        std::fs::rename(&home, parent.path().join("moved")).expect_err("it keeps its name");
        let user = User::current().expect("the user");
        close(&open, &user, CLOSING, INHERITED).expect("it is closed");
        assert!(!icacls(&home, &[]).contains("Everyone"));
        assert!(!is_owner_only(&home).expect("its list"));
        restrict(&home).expect("it is restricted");
        assert!(is_owner_only(&home).expect("its list"));
        assert!(is_owner_only(&file).expect("its list"));
    }

    /// A junction, which needs no privilege to make, is a link too.
    #[test]
    fn a_link_is_refused_and_what_it_names_is_left_alone() {
        let parent = open_directory();
        let target = parent.path().join("target");
        std::fs::create_dir(&target).expect("a directory");
        let home = parent.path().join("home");
        std::fs::create_dir(&home).expect("another");
        let link = home.join("link");
        let root = std::env::var_os("SystemRoot").expect("SystemRoot");
        // Parted by `\`: `cmd` looks for its switches in its own name too, and finds `/c`.
        let made = std::process::Command::new(PathBuf::from(root).join("System32\\cmd.exe"))
            .args(["/d", "/c", "mklink", "/J"])
            .args([&link, &target])
            .output()
            .expect("cmd runs");
        assert!(made.status.success(), "{made:?}");
        let before = icacls(&target, &[]);
        let refused = restrict(&link).expect_err("it is refused");
        assert_eq!(refused.kind(), ErrorKind::InvalidInput);
        is_owner_only(&link).expect_err("it is refused");
        restrict(&home).expect("what holds it is restricted");
        assert!(is_owner_only(&home).expect("its list"));
        assert_eq!(icacls(&target, &[]), before);
    }

    /// Either way, something made further down would not be the owner's alone.
    #[test]
    fn a_directory_that_stops_passing_its_entry_down_is_not_owner_only() {
        let parent = open_directory();
        let user = std::env::var("USERNAME").expect("USERNAME");
        let path = parent.path().join("private");
        create_dir(&path).expect("a private directory");
        icacls(&path, &["/reset"]);
        icacls(
            &path,
            &[
                "/inheritance:r",
                "/grant:r",
                &format!("{user}:(OI)(CI)(NP)F"),
            ],
        );
        assert_eq!(entries(&path), 1, "{}", icacls(&path, &[]));
        assert!(!is_owner_only(&path).expect("its list"));
        restrict(&path).expect("it is restricted");
        assert!(is_owner_only(&path).expect("its list"));

        // It names its owner alone today, and takes what its parent is given tomorrow.
        let inner = path.join("inner");
        std::fs::create_dir(&inner).expect("a directory in it");
        assert_eq!(entries(&inner), 1);
        assert!(!is_owner_only(&inner).expect("its list"));
    }

    #[test]
    fn restricting_a_file_takes_everyone_elses_access() {
        let directory = open_directory();
        let path = directory.path().join("file");
        std::fs::write(&path, "x").expect("a file");
        restrict(&path).expect("it is restricted");
        assert!(is_owner_only(&path).expect("its list"));
        assert_eq!(entries(&path), 1, "{}", icacls(&path, &[]));
        icacls(&path, &["/grant", &format!("{EVERYONE}:R")]);
        assert!(!is_owner_only(&path).expect("its list"));
    }

    /// Without an entry to inherit, Windows gives what is made in it the
    /// process's default list, which names others.
    #[test]
    fn a_directory_whose_entry_is_not_inherited_is_not_owner_only() {
        let parent = tempfile::tempdir().expect("a temporary directory");
        let path = parent.path().join("private");
        create_dir(&path).expect("a private directory");
        let user = std::env::var("USERNAME").expect("USERNAME");
        // Reset first: a grant alone leaves the entry that is inherited beside its own.
        icacls(&path, &["/reset"]);
        icacls(&path, &["/inheritance:r", "/grant:r", &format!("{user}:F")]);
        assert_eq!(entries(&path), 1);
        assert!(!is_owner_only(&path).expect("its list"));
        restrict(&path).expect("it is restricted");
        assert!(is_owner_only(&path).expect("its list"));
    }

    #[test]
    fn a_path_longer_than_windows_plain_limit_works() {
        let directory = tempfile::tempdir().expect("a temporary directory");
        let mut path = directory.path().to_path_buf();
        for _ in 0..4 {
            path.push("d".repeat(100));
            create_dir(&path).expect("a long directory");
            assert!(is_owner_only(&path).expect("its list"));
        }
        let file = path.join("file");
        create_file(&file).expect("a file in it");
        assert!(is_owner_only(&file).expect("its list"));
        restrict(&file).expect("already restricted");
    }
}
