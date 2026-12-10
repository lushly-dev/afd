//! Descriptor-anchored per-instance private index cache root
//! (`state/cache/index/<backend_id>/inst-<pid>-<rand>/`, mode `0700`; phase 6 section 4.8).
//!
//! Each live host instance opens its own private `inst-*` directory guarded by an OS advisory lock
//! on `.owner.lock` so concurrent CLI and `serve` processes never prune each other's pinned
//! segments. On Unix, every ancestor traversal, directory creation, lock open, atomic rename,
//! dead-sibling sweep, and drop cleanup uses [`CacheDirHandle`] (`openat`/`mkdirat`/`fchmod`/
//! `renameat`/`unlinkat` with `OFlags::NOFOLLOW | OFlags::DIRECTORY`), refusing symlinked
//! ancestors and propagating permission failures.
//!
//! Windows will not rename a directory while a file inside it is open, so there an instance is
//! `winst-<pid>-<rand>/` and its owner lock the sibling file `winst-<pid>-<rand>.lock`, published
//! already locked (created and locked under a `.tmp-winst-` name, then renamed, which an open file
//! allows) before its directory is created.
//! A sweep therefore never meets a live `inst-*` directory whose lock is absent or unlocked
//! (#4828).

use std::fs::File;
use std::path::{Path, PathBuf};

use umbel_store::StoreError;

use super::cache::{CacheDirHandle, validate_backend_id};
use crate::seal::{encode_hex, fill_random};

#[cfg(unix)]
const OWNER_LOCK_FILE: &str = ".owner.lock";
#[cfg(unix)]
const INST_PREFIX: &str = "inst-";
#[cfg(unix)]
const TMP_INST_PREFIX: &str = ".tmp-inst-";
/// Windows' instances have a prefix of their own: an older Umbel's Windows sweep removes any
/// `inst-*` directory without `.owner.lock` inside, which is every instance in this layout
/// (#4828).
#[cfg(not(unix))]
const INST_PREFIX: &str = "winst-";
#[cfg(not(unix))]
const TMP_INST_PREFIX: &str = ".tmp-winst-";
/// Windows' owner lock is the instance directory's sibling `winst-<pid>-<rand>.lock` (#4828).
#[cfg(not(unix))]
const SIBLING_LOCK_SUFFIX: &str = ".lock";

/// Live private index cache root (`<index_cache_base>/<backend_id>/inst-<pid>-<rand>/`).
///
/// Removing this handle deletes its `inst-*` directory via the anchored `backend_dir` descriptor.
pub struct InstanceCacheRoot {
    backend_dir: CacheDirHandle,
    inst_name: String,
    path: PathBuf,
    owner_lock: Option<File>,
}

impl InstanceCacheRoot {
    /// Open or create `<index_cache_base>/<backend_id>/inst-<pid>-<rand>/` using descriptor-anchored
    /// no-follow traversal, sweeping dead `inst-*` siblings and refusing any symlinked ancestor.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `backend_id` is invalid or any ancestor is a symlink;
    /// [`StoreError::Io`] on permission, locking, or filesystem failures.
    pub fn open(index_cache_base: &Path, backend_id: &str) -> Result<Self, StoreError> {
        validate_backend_id(backend_id)?;
        let base_dir = CacheDirHandle::open_or_create_root(index_cache_base)?;
        let backend_dir = base_dir
            .walk_child_dir(backend_id, true)?
            .ok_or_else(|| StoreError::Io("failed to open backend index cache dir".to_owned()))?;
        sweep_dead_instances(&backend_dir)?;

        let mut rand = [0u8; 6];
        fill_random(&mut rand)?;
        let suffix = format!("{}-{}", std::process::id(), encode_hex(&rand));
        let tmp_name = format!("{TMP_INST_PREFIX}{suffix}");
        let inst_name = format!("{INST_PREFIX}{suffix}");
        let lock_file = publish_locked(&backend_dir, &tmp_name, &inst_name)?;
        let path = index_cache_base.join(backend_id).join(&inst_name);
        Ok(Self {
            backend_dir,
            inst_name,
            path,
            owner_lock: Some(lock_file),
        })
    }

    /// Filesystem path of this private instance cache root, suitable for `PgIndex::open`.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Create `inst_name` with its owner lock held, by way of `tmp_name`: the directory with
/// `.owner.lock` locked inside it, renamed into place.
#[cfg(unix)]
fn publish_locked(
    backend_dir: &CacheDirHandle,
    tmp_name: &str,
    inst_name: &str,
) -> Result<File, StoreError> {
    let tmp_dir = backend_dir
        .walk_child_dir(tmp_name, true)?
        .ok_or_else(|| StoreError::Io("failed to create temp instance cache dir".to_owned()))?;
    let lock_file = match open_owner_lock(&tmp_dir) {
        Ok(file) => file,
        Err(err) => {
            drop(tmp_dir);
            let _ = backend_dir.remove_child_tree(tmp_name);
            return Err(err);
        }
    };
    if let Err(err) = lock_file.lock() {
        drop(lock_file);
        drop(tmp_dir);
        let _ = backend_dir.remove_child_tree(tmp_name);
        return Err(StoreError::Io(format!(
            "lock instance index cache `{inst_name}`: {err}"
        )));
    }
    drop(tmp_dir);
    if let Err(err) = rename_child_dir(backend_dir, tmp_name, inst_name) {
        drop(lock_file);
        let _ = backend_dir.remove_child_tree(tmp_name);
        return Err(err);
    }
    Ok(lock_file)
}

/// Create `inst_name` with its owner lock held: the sibling `<inst_name>.lock`, created and
/// locked as `<tmp_name>.lock` and renamed into place, then the directory (#4828).
#[cfg(not(unix))]
fn publish_locked(
    backend_dir: &CacheDirHandle,
    tmp_name: &str,
    inst_name: &str,
) -> Result<File, StoreError> {
    let tmp_lock = backend_dir.path.join(sibling_lock_name(tmp_name));
    let lock_file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&tmp_lock)
        .map_err(|e| StoreError::Io(format!("create `{}`: {e}", tmp_lock.display())))?;
    let published = lock_file
        .lock()
        .map_err(|e| StoreError::Io(format!("lock instance index cache `{inst_name}`: {e}")))
        .and_then(|()| {
            rename_child_dir(
                backend_dir,
                &sibling_lock_name(tmp_name),
                &sibling_lock_name(inst_name),
            )
        });
    if let Err(err) = published {
        let _ = lock_file.unlock();
        drop(lock_file);
        let _ = std::fs::remove_file(&tmp_lock);
        return Err(err);
    }
    if let Err(err) = backend_dir.walk_child_dir(inst_name, true) {
        let _ = backend_dir.remove_child_tree(inst_name);
        let _ = lock_file.unlock();
        drop(lock_file);
        let _ = backend_dir.unlink_entry(&sibling_lock_name(inst_name));
        return Err(err);
    }
    Ok(lock_file)
}

/// The owner lock beside instance directory `name` on Windows.
#[cfg(not(unix))]
fn sibling_lock_name(name: &str) -> String {
    format!("{name}{SIBLING_LOCK_SUFFIX}")
}

impl Drop for InstanceCacheRoot {
    fn drop(&mut self) {
        let removed = self.backend_dir.remove_child_tree(&self.inst_name);
        // Unlocked, not only closed, for the reason the sweep gives (#4296): if the removal
        // failed before `.owner.lock` went, a forked child's copy would otherwise keep this
        // instance looking live to the next sweep.
        if let Some(lock) = self.owner_lock.take() {
            let _ = lock.unlock();
        }
        // Windows' lock is beside the directory, and goes only once the directory has: a
        // directory left behind keeps its unlocked lock, which the next sweep takes (#4828).
        #[cfg(not(unix))]
        if removed.is_ok() {
            let _ = self
                .backend_dir
                .unlink_entry(&sibling_lock_name(&self.inst_name));
        }
        #[cfg(unix)]
        let _ = removed;
    }
}

#[cfg(unix)]
fn open_owner_lock(dir: &CacheDirHandle) -> Result<File, StoreError> {
    use rustix::fs::{Mode, OFlags, fchmod, openat};

    let fd = openat(
        &dir.fd,
        OWNER_LOCK_FILE,
        OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )
    .map_err(|e| StoreError::Io(format!("open `{OWNER_LOCK_FILE}`: {e}")))?;
    fchmod(&fd, Mode::RUSR | Mode::WUSR)
        .map_err(|e| StoreError::Io(format!("chmod 0600 `{OWNER_LOCK_FILE}`: {e}")))?;
    Ok(File::from(fd))
}

#[cfg(unix)]
fn rename_child_dir(parent: &CacheDirHandle, from: &str, to: &str) -> Result<(), StoreError> {
    use rustix::fs::{fsync, renameat};

    renameat(&parent.fd, from, &parent.fd, to).map_err(|e| {
        StoreError::Io(format!(
            "publish instance index cache `{from}` -> `{to}`: {e}"
        ))
    })?;
    let _ = fsync(&parent.fd);
    Ok(())
}

#[cfg(not(unix))]
fn rename_child_dir(parent: &CacheDirHandle, from: &str, to: &str) -> Result<(), StoreError> {
    std::fs::rename(parent.path.join(from), parent.path.join(to)).map_err(|e| {
        StoreError::Io(format!(
            "publish instance index cache `{from}` -> `{to}`: {e}"
        ))
    })
}

#[cfg(unix)]
fn sweep_dead_instances(backend_dir: &CacheDirHandle) -> Result<(), StoreError> {
    use rustix::fs::{AtFlags, FileType, Mode, OFlags, openat, statat};
    use rustix::io::Errno;

    let names = backend_dir.list_entry_names()?;
    for name in names {
        if !name.starts_with(INST_PREFIX) {
            continue;
        }
        let st = match statat(&backend_dir.fd, name.as_str(), AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) => st,
            Err(Errno::NOENT) => continue,
            Err(err) => {
                return Err(StoreError::Io(format!(
                    "stat dead instance cache `{name}`: {err}"
                )));
            }
        };
        if FileType::from_raw_mode(st.st_mode) != FileType::Directory {
            continue;
        }
        let Some(child) = backend_dir.walk_child_dir(&name, false)? else {
            continue;
        };
        match openat(
            &child.fd,
            OWNER_LOCK_FILE,
            OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => {
                let lock_file = File::from(fd);
                // Hold the lock across descriptor-relative removal so no sibling races it.
                match lock_file.try_lock() {
                    Ok(()) => {
                        #[cfg(test)]
                        tests::inherit_sweep_lock(&lock_file);
                        drop(child);
                        let removed = backend_dir.remove_child_tree(&name);
                        // Unlock explicitly rather than by closing. A child process forked by
                        // another thread while this descriptor was open shares its open file
                        // description, and so its `flock`, until it execs. Closing only our copy
                        // would leave the sibling locked for that window, and the next sweep
                        // would skip it as live (#4296). Unlocking releases it for every copy.
                        let _ = lock_file.unlock();
                        removed?;
                    }
                    Err(std::fs::TryLockError::WouldBlock) => {}
                    Err(std::fs::TryLockError::Error(err)) => {
                        return Err(StoreError::Io(format!(
                            "lock dead instance cache `{name}`: {err}"
                        )));
                    }
                }
            }
            Err(Errno::NOENT) => {
                // `inst-*` is published atomically from `.tmp-inst-*` with `.owner.lock` already
                // locked, so a lockless `inst-*` can only be a partial drop/sweep leftover.
                drop(child);
                backend_dir.remove_child_tree(&name)?;
            }
            Err(err) => {
                return Err(StoreError::Io(format!(
                    "open owner lock for `{name}`: {err}"
                )));
            }
        }
    }
    Ok(())
}

/// Remove every dead instance: an `inst-*` directory or `inst-*.lock` whose sibling lock can be
/// taken, or a directory with no sibling lock at all. A live instance publishes its lock, locked,
/// before its directory exists, so neither is ever a live one (#4828). A directory goes before its
/// lock, which is held meanwhile so no other sweep takes it twice; a removal that fails keeps the
/// lock for the next sweep.
#[cfg(not(unix))]
fn sweep_dead_instances(backend_dir: &CacheDirHandle) -> Result<(), StoreError> {
    let names = backend_dir.list_entry_names()?;
    for name in names {
        if !name.starts_with(INST_PREFIX) {
            continue;
        }
        let meta = match std::fs::symlink_metadata(backend_dir.path.join(&name)) {
            Ok(meta) => meta,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                return Err(StoreError::Io(format!(
                    "stat dead instance cache `{name}`: {err}"
                )));
            }
        };
        let file_type = meta.file_type();
        let (dir_name, lock_name) = if file_type.is_symlink() {
            continue;
        } else if file_type.is_dir() {
            (name.clone(), sibling_lock_name(&name))
        } else if let Some(dir_name) = name.strip_suffix(SIBLING_LOCK_SUFFIX)
            && file_type.is_file()
        {
            (dir_name.to_owned(), name.clone())
        } else {
            continue;
        };
        let lock_path = backend_dir.path.join(&lock_name);
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
        {
            Ok(file) => match file.try_lock() {
                Ok(()) => {
                    let removed = remove_dir_if_present(backend_dir, &dir_name);
                    let _ = file.unlock();
                    drop(file);
                    removed?;
                    // A lock that will not go now is free, and the next sweep takes it.
                    let _ = backend_dir.unlink_entry(&lock_name);
                }
                Err(std::fs::TryLockError::WouldBlock) => {}
                Err(std::fs::TryLockError::Error(err)) => {
                    return Err(StoreError::Io(format!(
                        "lock dead instance cache `{dir_name}`: {err}"
                    )));
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                remove_dir_if_present(backend_dir, &dir_name)?;
            }
            // A lock being deleted cannot be opened, and is deleted only after its directory, so
            // with the directory gone it is another sweep's or a closing instance's to finish.
            Err(err)
                if err.kind() == std::io::ErrorKind::PermissionDenied
                    && std::fs::symlink_metadata(backend_dir.path.join(&dir_name))
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => {}
            Err(err) => {
                return Err(StoreError::Io(format!(
                    "open owner lock for `{dir_name}`: {err}"
                )));
            }
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn remove_dir_if_present(backend_dir: &CacheDirHandle, name: &str) -> Result<(), StoreError> {
    match std::fs::symlink_metadata(backend_dir.path.join(name)) {
        Ok(meta) if meta.file_type().is_dir() && !meta.file_type().is_symlink() => {
            backend_dir.remove_child_tree(name)
        }
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(StoreError::Io(format!(
            "stat dead instance cache `{name}`: {err}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    thread_local! {
        /// When set, the sweep's lock descriptor is cloned here once it is locked: a stand-in
        /// for a child that another thread forks while the descriptor is open (#4296, #4438).
        static INHERITED_SWEEP_LOCKS: std::cell::RefCell<Option<Vec<File>>> =
            const { std::cell::RefCell::new(None) };
    }

    #[cfg(unix)]
    pub(super) fn inherit_sweep_lock(lock: &File) {
        INHERITED_SWEEP_LOCKS.with_borrow_mut(|held| {
            if let Some(held) = held {
                held.push(lock.try_clone().expect("clone sweep lock descriptor"));
            }
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_sweep_unlocks_the_dead_sibling_whatever_still_shares_its_descriptor() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let base = dir.path().join("index");
        // The dead sibling itself is read-only, so its removal fails at the first entry whatever
        // order the directory lists them in, and `.owner.lock` survives for the next sweep.
        let dead = base.join("pg").join("inst-888888-readonly");
        std::fs::create_dir_all(&dead).unwrap();
        std::fs::write(dead.join(OWNER_LOCK_FILE), b"").unwrap();
        std::fs::write(dead.join("segment"), b"plaintext").unwrap();
        std::fs::set_permissions(&dead, std::fs::Permissions::from_mode(0o500)).unwrap();
        if std::fs::File::create(dead.join(".probe")).is_ok() {
            // Permission bits do not stop this user (root), so the removal cannot be made to fail.
            return;
        }

        INHERITED_SWEEP_LOCKS.with_borrow_mut(|held| *held = Some(Vec::new()));
        let failed = InstanceCacheRoot::open(&base, "pg");
        let inherited = INHERITED_SWEEP_LOCKS.with_borrow_mut(Option::take).unwrap();
        assert!(
            matches!(failed, Err(StoreError::Io(_))),
            "the removal must fail in the read-only dead sibling"
        );
        assert_eq!(
            inherited.len(),
            1,
            "the sweep must have locked the dead sibling"
        );

        std::fs::set_permissions(&dead, std::fs::Permissions::from_mode(0o700)).unwrap();
        let recovered = InstanceCacheRoot::open(&base, "pg").expect("open after chmod 700");
        assert!(
            !dead.exists(),
            "the next sweep must take the dead sibling while a forked copy of the failed \
             sweep's descriptor is still open"
        );
        drop(recovered);
        drop(inherited);
    }

    #[test]
    fn instance_cache_root_isolates_siblings_sweeps_dead_and_refuses_symlinks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base = dir.path().join("state").join("cache").join("index");

        let a = InstanceCacheRoot::open(&base, "pg").expect("open a");
        let b = InstanceCacheRoot::open(&base, "pg").expect("open b");
        assert_ne!(a.path(), b.path());
        assert!(a.path().is_dir());
        assert!(b.path().is_dir());

        // Simulate a crashed prior instance (unlocked `.owner.lock`).
        let dead = base
            .join("pg")
            .join(format!("{INST_PREFIX}999999-deadbeef"));
        std::fs::create_dir_all(&dead).unwrap();
        std::fs::write(dead.join(".owner.lock"), b"").unwrap();
        std::fs::write(dead.join("leftover"), b"x").unwrap();

        let c = InstanceCacheRoot::open(&base, "pg").expect("open c");
        assert!(!dead.exists(), "dead sibling must be swept on open");
        assert!(a.path().is_dir(), "live sibling a must survive sweep");
        assert!(b.path().is_dir(), "live sibling b must survive sweep");

        let a_path = a.path().to_path_buf();
        drop(a);
        assert!(!a_path.exists(), "dropping handle must remove its inst dir");
        drop(b);
        drop(c);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            // A dead sibling whose removal fails (e.g., permission denied inside a read-only
            // subdirectory) MUST fail `InstanceCacheRoot::open` rather than silently leaving
            // stale plaintext on disk.
            let locked_dead = base.join("pg").join("inst-888888-readonly");
            let nested = locked_dead.join("sub");
            std::fs::create_dir_all(&nested).unwrap();
            std::fs::write(locked_dead.join(".owner.lock"), b"").unwrap();
            std::fs::write(nested.join("segment"), b"plaintext").unwrap();
            std::fs::set_permissions(&nested, std::fs::Permissions::from_mode(0o500)).unwrap();
            if std::fs::File::create(nested.join(".probe")).is_err() {
                let sweep_err = InstanceCacheRoot::open(&base, "pg")
                    .err()
                    .expect("dead sibling removal failure must propagate from open");
                assert!(
                    matches!(sweep_err, StoreError::Io(_)),
                    "expected StoreError::Io on sweep permission failure, got {sweep_err:?}"
                );
            }
            std::fs::set_permissions(&nested, std::fs::Permissions::from_mode(0o700)).unwrap();
            let recovered = InstanceCacheRoot::open(&base, "pg").expect("open after chmod 700");
            assert!(!locked_dead.exists(), "dead sibling swept once writable");
            drop(recovered);

            // Listing an already-unlinked CacheDirHandle (concurrent sweep race) returns empty
            // rather than `StoreError::Io(ENOENT)`.
            let race_parent = CacheDirHandle::open_or_create_root(&base.join("pg")).unwrap();
            let victim = race_parent
                .walk_child_dir("inst-777777-unlinked", true)
                .unwrap()
                .unwrap();
            race_parent
                .remove_child_tree("inst-777777-unlinked")
                .unwrap();
            assert_eq!(
                victim
                    .list_entry_names()
                    .expect("unlinked dir listing should return empty"),
                Vec::<String>::new()
            );

            let outside = tempfile::tempdir().expect("outside dir");
            let sym_root = dir.path().join("sym_state");
            std::os::unix::fs::symlink(outside.path(), &sym_root).expect("symlink");
            let err = InstanceCacheRoot::open(&sym_root.join("cache").join("index"), "pg")
                .err()
                .expect("symlinked ancestor must be refused");
            assert!(
                matches!(err, StoreError::Invalid(_)),
                "expected StoreError::Invalid for symlinked ancestor, got {err:?}"
            );
            assert!(
                !outside.path().join("cache").exists(),
                "symlinked ancestor must never receive created directories"
            );
        }
    }

    /// Windows publishes the owner lock beside the directory, locked before the directory exists,
    /// and removes both on drop (#4828).
    #[cfg(not(unix))]
    #[test]
    fn a_windows_instance_is_locked_beside_its_directory_until_dropped() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base = dir.path().join("index");
        let a = InstanceCacheRoot::open(&base, "pg").expect("open a");
        let name = a.path().file_name().unwrap().to_str().unwrap().to_owned();
        assert!(
            !name.starts_with("inst-"),
            "an older Umbel's Windows sweep removes `inst-*` directories with no lock inside"
        );
        let lock_path = base.join("pg").join(sibling_lock_name(&name));
        let probe = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .expect("the sibling lock is published");
        assert!(
            matches!(probe.try_lock(), Err(std::fs::TryLockError::WouldBlock)),
            "a live instance's sibling lock is held"
        );
        drop(probe);
        let leftovers: Vec<String> = std::fs::read_dir(base.join("pg"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|entry| entry.starts_with(TMP_INST_PREFIX))
            .collect();
        assert!(
            leftovers.is_empty(),
            "nothing left at a temporary name: {leftovers:?}"
        );

        let a_path = a.path().to_path_buf();
        drop(a);
        assert!(
            !a_path.exists(),
            "dropping the handle removes its directory"
        );
        assert!(!lock_path.exists(), "and then its sibling lock");
    }

    /// The Windows sweep takes a directory whose sibling lock is free or missing and a lock with
    /// no directory, and leaves an instance whose lock another process holds (#4828).
    #[cfg(not(unix))]
    #[test]
    fn the_windows_sweep_takes_only_instances_whose_lock_is_free() {
        let dir = tempfile::tempdir().expect("tempdir");
        let base = dir.path().join("index");
        let pg = base.join("pg");
        std::fs::create_dir_all(&pg).unwrap();

        let dead = pg.join(format!("{INST_PREFIX}999999-deadbeef"));
        std::fs::create_dir_all(&dead).unwrap();
        std::fs::write(dead.join("leftover"), b"x").unwrap();
        std::fs::write(pg.join(format!("{INST_PREFIX}999999-deadbeef.lock")), b"").unwrap();
        let lockless = pg.join(format!("{INST_PREFIX}999998-lockless"));
        std::fs::create_dir_all(&lockless).unwrap();
        let orphan_lock = pg.join(format!("{INST_PREFIX}999997-orphan.lock"));
        std::fs::write(&orphan_lock, b"").unwrap();
        let elsewhere = pg.join(format!("{INST_PREFIX}999996-elsewhere"));
        std::fs::create_dir_all(&elsewhere).unwrap();
        let held = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(pg.join(format!("{INST_PREFIX}999996-elsewhere.lock")))
            .unwrap();
        held.lock().unwrap();

        let opened = InstanceCacheRoot::open(&base, "pg").expect("open");
        assert!(!dead.exists(), "a directory whose lock is free is swept");
        assert!(
            !pg.join(format!("{INST_PREFIX}999999-deadbeef.lock"))
                .exists(),
            "and its lock"
        );
        assert!(!lockless.exists(), "a directory with no lock is swept");
        assert!(!orphan_lock.exists(), "a lock with no directory is swept");
        assert!(
            elsewhere.is_dir(),
            "an instance whose lock is held survives"
        );
        assert!(
            pg.join(format!("{INST_PREFIX}999996-elsewhere.lock"))
                .exists()
        );

        held.unlock().unwrap();
        drop(held);
        drop(opened);
        let reopened = InstanceCacheRoot::open(&base, "pg").expect("reopen");
        assert!(
            !elsewhere.exists(),
            "once its lock is free, it is swept too"
        );
        drop(reopened);
    }
}
