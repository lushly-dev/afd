//! Anchored directory handle (`DirHandle`) and strict regular-file `0600` helpers for
//! [`super::FilesKeyring`] (split out of `files.rs`).

use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
#[cfg(not(unix))]
use std::path::PathBuf;

use umbel_store::StoreError;

use crate::keyring::files::FileId;
use crate::seal::{encode_hex, fill_random};

pub(in crate::keyring) fn temp_name(leaf: &str) -> Result<String, StoreError> {
    let mut rand_suffix = [0u8; 8];
    fill_random(&mut rand_suffix)?;
    Ok(format!(".{leaf}.tmp-{}", encode_hex(&rand_suffix)))
}

#[cfg(unix)]
pub(in crate::keyring) fn verify_regular_0600(file: &File, label: &str) -> Result<(), StoreError> {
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
pub(in crate::keyring) fn verify_regular_0600(file: &File, label: &str) -> Result<(), StoreError> {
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
pub(in crate::keyring) struct DirHandle {
    pub(in crate::keyring) fd: rustix::fd::OwnedFd,
}

#[cfg(unix)]
impl DirHandle {
    pub(in crate::keyring) fn open_or_create_root(path: &Path) -> Result<Self, StoreError> {
        Self::open_root_inner(path, true)
    }

    pub(in crate::keyring) fn open_root_readonly(path: &Path) -> Result<Self, StoreError> {
        Self::open_root_inner(path, false)
    }

    fn open_root_inner(path: &Path, create_and_chmod: bool) -> Result<Self, StoreError> {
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
                        Err(Errno::NOENT) if create_and_chmod => {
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
        if create_and_chmod {
            fchmod(&cur_fd, Mode::RWXU).map_err(|e| {
                StoreError::Io(format!("cannot chmod 0700 {}: {e}", path.display()))
            })?;
        }
        Ok(Self { fd: cur_fd })
    }

    pub(in crate::keyring) fn sync_dir(&self) -> Result<(), StoreError> {
        rustix::fs::fsync(&self.fd)
            .map_err(|e| StoreError::Io(format!("cannot fsync keyring dir: {e}")))
    }

    pub(in crate::keyring) fn walk_dirs(
        &self,
        segments: &[&str],
        create: bool,
    ) -> Result<Option<Self>, StoreError> {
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

    pub(in crate::keyring) fn stat_file_id_no_follow(
        &self,
        name: &str,
    ) -> Result<Option<FileId>, StoreError> {
        use rustix::fs::{AtFlags, FileType, statat};
        use rustix::io::Errno;

        match statat(&self.fd, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile => Err(
                StoreError::invalid(format!("keyring refuses non-regular file `{name}`")),
            ),
            #[allow(clippy::unnecessary_cast)]
            Ok(st) => Ok(Some((st.st_dev as u64, st.st_ino as u64))),
            Err(Errno::NOENT) => Ok(None),
            Err(e) => Err(map_errno(Path::new(name), e)),
        }
    }

    pub(in crate::keyring) fn exists_no_follow(&self, name: &str) -> Result<bool, StoreError> {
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

    /// Whether `name` is a regular file, without following a symbolic link. `false` for a link,
    /// a FIFO, a directory, any other kind and a name that is not there.
    pub(in crate::keyring) fn is_regular_no_follow(&self, name: &str) -> Result<bool, StoreError> {
        use rustix::fs::{AtFlags, FileType, statat};
        use rustix::io::Errno;

        match statat(&self.fd, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) => Ok(FileType::from_raw_mode(st.st_mode) == FileType::RegularFile),
            Err(Errno::NOENT) => Ok(false),
            Err(e) => Err(map_errno(Path::new(name), e)),
        }
    }

    pub(in crate::keyring) fn open_or_create_0600(&self, name: &str) -> Result<File, StoreError> {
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

    pub(in crate::keyring) fn open_write_no_follow(&self, name: &str) -> Result<File, StoreError> {
        use rustix::fs::{Mode, OFlags, openat};
        let fd = openat(
            &self.fd,
            name,
            // `NONBLOCK` changes nothing for a regular file; a FIFO with no reader is refused
            // (`ENXIO`) where the open would otherwise wait for one.
            OFlags::WRONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .map_err(|e| map_errno(Path::new(name), e))?;
        Ok(File::from(fd))
    }

    pub(in crate::keyring) fn read_strict_file_with_id(
        &self,
        name: &str,
        max_bytes: Option<u64>,
    ) -> Result<(Vec<u8>, Option<FileId>), StoreError> {
        use rustix::fs::{Mode, OFlags, openat};
        use std::os::unix::fs::MetadataExt as _;
        let fd = openat(
            &self.fd,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| map_errno(Path::new(name), e))?;
        let mut file = File::from(fd);
        verify_regular_0600(&file, name)?;
        let meta = file
            .metadata()
            .map_err(|err| StoreError::Io(format!("cannot stat `{name}`: {err}")))?;
        let file_id = Some((meta.dev(), meta.ino()));
        if let Some(limit) = max_bytes {
            if meta.len() > limit {
                return Err(StoreError::Corrupt(format!(
                    "keyring file `{name}` exceeds {limit}-byte limit ({} bytes)",
                    meta.len()
                )));
            }
            let mut buf = Vec::new();
            file.take(limit.saturating_add(1))
                .read_to_end(&mut buf)
                .map_err(|err| StoreError::Io(format!("cannot read `{name}`: {err}")))?;
            if (buf.len() as u64) > limit {
                return Err(StoreError::Corrupt(format!(
                    "keyring file `{name}` exceeds {limit}-byte limit"
                )));
            }
            return Ok((buf, file_id));
        }
        let mut buf = Vec::new();
        file.read_to_end(&mut buf)
            .map_err(|err| StoreError::Io(format!("cannot read `{name}`: {err}")))?;
        Ok((buf, file_id))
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

    pub(in crate::keyring) fn create_once_0600_detailed(
        &self,
        name: &str,
        bytes: &[u8],
    ) -> Result<bool, (bool, StoreError)> {
        use rustix::fs::{AtFlags, fsync, linkat, unlinkat};
        use rustix::io::Errno;

        let tmp = temp_name(name).map_err(|e| (false, e))?;
        self.create_temp_0600(&tmp, bytes).map_err(|e| (false, e))?;
        let link_res = linkat(&self.fd, &tmp, &self.fd, name, AtFlags::empty());
        let _ = unlinkat(&self.fd, &tmp, AtFlags::empty());
        match link_res {
            Ok(()) => {
                fsync(&self.fd).map_err(|e| {
                    (
                        true,
                        StoreError::Io(format!("cannot fsync keyring dir: {e}")),
                    )
                })?;
                Ok(true)
            }
            Err(Errno::EXIST) => Ok(false),
            Err(e) => Err((false, map_errno(Path::new(name), e))),
        }
    }

    /// Publish an immutable key file once inside this anchored directory (`linkat`, never
    /// overwriting an existing entry) and `fsync` the directory descriptor.
    pub(in crate::keyring) fn create_once_0600(
        &self,
        name: &str,
        bytes: &[u8],
    ) -> Result<bool, StoreError> {
        self.create_once_0600_detailed(name, bytes)
            .map_err(|(_, e)| e)
    }

    pub(in crate::keyring) fn atomic_replace_0600_detailed(
        &self,
        name: &str,
        bytes: &[u8],
    ) -> Result<(), (bool, StoreError)> {
        use rustix::fs::{AtFlags, fsync, renameat, unlinkat};
        let _ = self.exists_no_follow(name).map_err(|e| (false, e))?;
        let tmp = temp_name(name).map_err(|e| (false, e))?;
        self.create_temp_0600(&tmp, bytes).map_err(|e| (false, e))?;
        if let Err(e) = renameat(&self.fd, &tmp, &self.fd, name) {
            let _ = unlinkat(&self.fd, &tmp, AtFlags::empty());
            return Err((false, map_errno(Path::new(name), e)));
        }
        fsync(&self.fd).map_err(|e| {
            (
                true,
                StoreError::Io(format!("cannot fsync keyring dir: {e}")),
            )
        })?;
        Ok(())
    }

    /// Atomically replace mutable metadata (`state.json`) inside this anchored directory via
    /// `renameat` + directory `fsync`.
    pub(in crate::keyring) fn atomic_replace_0600(
        &self,
        name: &str,
        bytes: &[u8],
    ) -> Result<(), StoreError> {
        self.atomic_replace_0600_detailed(name, bytes)
            .map_err(|(_, e)| e)
    }

    pub(in crate::keyring) fn unlink_file(&self, name: &str) -> Result<(), StoreError> {
        use rustix::fs::{AtFlags, fsync, unlinkat};
        unlinkat(&self.fd, name, AtFlags::empty()).map_err(|e| map_errno(Path::new(name), e))?;
        fsync(&self.fd).map_err(|e| StoreError::Io(format!("cannot fsync keyring dir: {e}")))?;
        Ok(())
    }

    pub(in crate::keyring) fn list_entry_names(&self) -> Result<Vec<String>, StoreError> {
        use rustix::fs::{Dir, Mode, OFlags, openat};
        let dup_fd = openat(
            &self.fd,
            ".",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| map_errno(Path::new("."), e))?;
        let mut dir = Dir::read_from(dup_fd)
            .map_err(|e| StoreError::Io(format!("cannot read keyring dir: {e}")))?;
        let mut out = Vec::new();
        for entry in dir.by_ref() {
            let entry =
                entry.map_err(|e| StoreError::Io(format!("cannot iterate keyring dir: {e}")))?;
            if let Ok(name) = entry.file_name().to_str()
                && name != "."
                && name != ".."
            {
                out.push(name.to_owned());
            }
        }
        Ok(out)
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
pub(in crate::keyring) struct DirHandle {
    pub(in crate::keyring) path: PathBuf,
}

#[cfg(not(unix))]
impl DirHandle {
    pub(in crate::keyring) fn open_or_create_root(path: &Path) -> Result<Self, StoreError> {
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

    pub(in crate::keyring) fn open_root_readonly(path: &Path) -> Result<Self, StoreError> {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|e| StoreError::Io(format!("cannot stat {}: {e}", path.display())))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(StoreError::invalid(format!(
                "keyring refuses symlink or non-directory at {}",
                path.display()
            )));
        }
        Ok(Self {
            path: path.to_path_buf(),
        })
    }

    pub(in crate::keyring) fn sync_dir(&self) -> Result<(), StoreError> {
        Ok(())
    }

    pub(in crate::keyring) fn walk_dirs(
        &self,
        segments: &[&str],
        create: bool,
    ) -> Result<Option<Self>, StoreError> {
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

    pub(in crate::keyring) fn stat_file_id_no_follow(
        &self,
        name: &str,
    ) -> Result<Option<FileId>, StoreError> {
        let _ = self.exists_no_follow(name)?;
        Ok(None)
    }

    pub(in crate::keyring) fn exists_no_follow(&self, name: &str) -> Result<bool, StoreError> {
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

    /// Whether `name` is a regular file, without following a symbolic link. `false` for a link,
    /// a directory, any other kind and a name that is not there.
    pub(in crate::keyring) fn is_regular_no_follow(&self, name: &str) -> Result<bool, StoreError> {
        let p = self.path.join(name);
        match std::fs::symlink_metadata(&p) {
            Ok(meta) => Ok(meta.file_type().is_file()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(StoreError::Io(format!("cannot stat {}: {e}", p.display()))),
        }
    }

    pub(in crate::keyring) fn open_or_create_0600(&self, name: &str) -> Result<File, StoreError> {
        let _ = self.exists_no_follow(name)?;
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.path.join(name))
            .map_err(|e| StoreError::Io(format!("cannot open `{name}`: {e}")))
    }

    pub(in crate::keyring) fn open_write_no_follow(&self, name: &str) -> Result<File, StoreError> {
        let _ = self.exists_no_follow(name)?;
        std::fs::OpenOptions::new()
            .write(true)
            .open(self.path.join(name))
            .map_err(|e| StoreError::Io(format!("cannot open `{name}`: {e}")))
    }

    pub(in crate::keyring) fn read_strict_file_with_id(
        &self,
        name: &str,
        max_bytes: Option<u64>,
    ) -> Result<(Vec<u8>, Option<FileId>), StoreError> {
        let _ = self.exists_no_follow(name)?;
        let mut file = File::open(self.path.join(name))
            .map_err(|e| StoreError::Io(format!("cannot open `{name}`: {e}")))?;
        verify_regular_0600(&file, name)?;
        let meta = file
            .metadata()
            .map_err(|e| StoreError::Io(format!("cannot stat `{name}`: {e}")))?;
        if let Some(limit) = max_bytes {
            if meta.len() > limit {
                return Err(StoreError::Corrupt(format!(
                    "keyring file `{name}` exceeds {limit}-byte limit ({} bytes)",
                    meta.len()
                )));
            }
            let mut buf = Vec::new();
            file.take(limit.saturating_add(1))
                .read_to_end(&mut buf)
                .map_err(|e| StoreError::Io(format!("cannot read `{name}`: {e}")))?;
            if (buf.len() as u64) > limit {
                return Err(StoreError::Corrupt(format!(
                    "keyring file `{name}` exceeds {limit}-byte limit"
                )));
            }
            return Ok((buf, None));
        }
        let mut buf = Vec::new();
        file.read_to_end(&mut buf)
            .map_err(|e| StoreError::Io(format!("cannot read `{name}`: {e}")))?;
        Ok((buf, None))
    }

    pub(in crate::keyring) fn create_once_0600_detailed(
        &self,
        name: &str,
        bytes: &[u8],
    ) -> Result<bool, (bool, StoreError)> {
        self.create_once_0600(name, bytes).map_err(|e| (false, e))
    }

    pub(in crate::keyring) fn create_once_0600(
        &self,
        name: &str,
        bytes: &[u8],
    ) -> Result<bool, StoreError> {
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

    pub(in crate::keyring) fn atomic_replace_0600_detailed(
        &self,
        name: &str,
        bytes: &[u8],
    ) -> Result<(), (bool, StoreError)> {
        self.atomic_replace_0600(name, bytes)
            .map_err(|e| (false, e))
    }

    pub(in crate::keyring) fn atomic_replace_0600(
        &self,
        name: &str,
        bytes: &[u8],
    ) -> Result<(), StoreError> {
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

    pub(in crate::keyring) fn unlink_file(&self, name: &str) -> Result<(), StoreError> {
        std::fs::remove_file(self.path.join(name))
            .map_err(|e| StoreError::Io(format!("cannot remove `{name}`: {e}")))
    }

    pub(in crate::keyring) fn list_entry_names(&self) -> Result<Vec<String>, StoreError> {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&self.path)
            .map_err(|e| StoreError::Io(format!("cannot read {}: {e}", self.path.display())))?
        {
            let entry = entry.map_err(|e| {
                StoreError::Io(format!("cannot iterate {}: {e}", self.path.display()))
            })?;
            if let Some(name) = entry.file_name().to_str() {
                out.push(name.to_owned());
            }
        }
        Ok(out)
    }
}
