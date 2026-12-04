//! The sweep of temporary files that an interrupted publication left in a [`super::FilesKeyring`]
//! (#3982).
//!
//! [`DirHandle`] publishes a key file or `state.json` by writing `.<leaf>.tmp-<16 hex digits>`
//! beside it, linking or renaming that into place and unlinking the temporary name. A process
//! killed between those steps leaves the temporary file behind, and it holds key bytes: a key
//! that was never published, or a second name of the one that was. Rotating the host keys and
//! cleaning up a scratch schema or a certify namespace each removed their own; nothing removed
//! the rest.
//!
//! Every publication runs under the keyring lock, which other processes honour too. So a
//! temporary file seen while holding that lock belongs to no publication still under way, and
//! opening the keyring removes every one it finds.
//!
//! Only a name this keyring could have written is touched: the temporary name of `state.json`
//! in the root, of a long-lived key file in `long_lived/` and of an epoch key file in an epoch
//! directory, and only when it is a regular file. Anything else is left as it is.

use std::fs::File;
use std::io::Write;

use umbel_store::StoreError;

use super::{DirHandle, STATE_FILE, verify_regular_0600};
use crate::keyring::files_ops::decode_long_lived_filename;
use crate::seal::KEY_BYTES;

/// The hex digits after `.tmp-` in a publication's temporary name (`files_dir.rs`, `temp_name`).
const SUFFIX_HEX: usize = 16;

/// The leaf of a publication's temporary name, `.<leaf>.tmp-<16 lowercase hex digits>`, or
/// `None` for any other name.
pub(super) fn temp_leaf(name: &str) -> Option<&str> {
    let (leaf, suffix) = name.strip_prefix('.')?.rsplit_once(".tmp-")?;
    let hex = suffix.len() == SUFFIX_HEX
        && suffix
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
    (hex && !leaf.is_empty()).then_some(leaf)
}

/// Whether `leaf` is what the keyring publishes in its root: `state.json`.
fn is_state_leaf(leaf: &str) -> bool {
    leaf == STATE_FILE
}

/// Whether `leaf` is a long-lived key's file name: the hex of its name, then `.key`.
fn is_long_lived_leaf(leaf: &str) -> bool {
    decode_long_lived_filename(leaf).is_some()
}

/// Whether `leaf` is an epoch key's file name: `epoch-<digits>.key`.
fn is_epoch_leaf(leaf: &str) -> bool {
    leaf.strip_prefix("epoch-")
        .and_then(|rest| rest.strip_suffix(".key"))
        .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether `file` has no other name. A temporary file that was linked into place before the
/// interruption shares its bytes with the published key, so only a sole name is overwritten.
#[cfg(unix)]
fn sole_name(file: &File) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    file.metadata().is_ok_and(|meta| meta.nlink() == 1)
}

/// Other platforms cannot tell here, so nothing is overwritten and the name is only removed.
#[cfg(not(unix))]
fn sole_name(_file: &File) -> bool {
    false
}

/// Overwrite the temporary file `name` when it has no other name, then unlink it. Anything that
/// is not a regular file is left: the keyring did not write it. The open never waits on a FIFO
/// put there after the check (`open_write_no_follow` does not block), so the sweep cannot hang
/// while the keyring lock is held.
fn remove_temp(dir: &DirHandle, name: &str) -> Result<bool, StoreError> {
    if !dir.is_regular_no_follow(name)? {
        return Ok(false);
    }
    if let Ok(mut file) = dir.open_write_no_follow(name)
        && verify_regular_0600(&file, name).is_ok()
        && sole_name(&file)
    {
        let _ = file
            .write_all(&[0u8; KEY_BYTES])
            .and_then(|()| file.sync_all());
    }
    dir.unlink_file(name)?;
    Ok(true)
}

/// What one sweep did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(super) struct Swept {
    /// Temporary files removed.
    pub(super) removed: u64,
    /// Temporary files, or directories that may hold some, that could not be read or removed.
    pub(super) failed: u64,
}

/// Remove the temporary files directly inside `dir` whose leaf passes `publishes`.
fn sweep_dir(dir: &DirHandle, publishes: fn(&str) -> bool, swept: &mut Swept) {
    let Ok(names) = dir.list_entry_names() else {
        swept.failed += 1;
        return;
    };
    for name in &names {
        if !temp_leaf(name).is_some_and(publishes) {
            continue;
        }
        match remove_temp(dir, name) {
            Ok(true) => swept.removed += 1,
            Ok(false) => {}
            Err(_) => swept.failed += 1,
        }
    }
}

/// Remove every temporary file an interrupted publication left under `root_dir`: in the root,
/// in `long_lived/` and in each `epochs/<backend>/<schema>/`. The caller holds the keyring lock.
///
/// It never stops the keyring from opening: a file or directory that cannot be read or removed
/// is counted in [`Swept::failed`] and left, since a keyring that cannot remove a file could not
/// publish one either and its keys must stay readable.
pub(super) fn sweep_stale_temps(root_dir: &DirHandle) -> Swept {
    let mut swept = Swept::default();
    sweep_dir(root_dir, is_state_leaf, &mut swept);
    match root_dir.walk_dirs(&["long_lived"], false) {
        Ok(Some(dir)) => sweep_dir(&dir, is_long_lived_leaf, &mut swept),
        Ok(None) => {}
        Err(_) => swept.failed += 1,
    }
    let epochs = match root_dir.walk_dirs(&["epochs"], false) {
        Ok(Some(epochs)) => epochs,
        Ok(None) => return swept,
        Err(_) => {
            swept.failed += 1;
            return swept;
        }
    };
    let Ok(backends) = epochs.list_entry_names() else {
        swept.failed += 1;
        return swept;
    };
    for backend in &backends {
        let Some(backend_dir) = subdirectory(&epochs, backend, &mut swept) else {
            continue;
        };
        let Ok(schemas) = backend_dir.list_entry_names() else {
            swept.failed += 1;
            continue;
        };
        for schema in &schemas {
            if let Some(dir) = subdirectory(&backend_dir, schema, &mut swept) {
                sweep_dir(&dir, is_epoch_leaf, &mut swept);
            }
        }
    }
    swept
}

/// The directory `name` inside `parent`. A regular file there holds no epoch keys and is passed
/// by; an entry that cannot be opened as a directory for any other reason is counted, since it
/// may hold temporary files the sweep did not reach.
fn subdirectory(parent: &DirHandle, name: &str, swept: &mut Swept) -> Option<DirHandle> {
    match parent.walk_dirs(&[name], false) {
        Ok(dir) => dir,
        Err(_) => {
            if !parent.is_regular_no_follow(name).unwrap_or(false) {
                swept.failed += 1;
            }
            None
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::super::{FilesKeyring, KeyringBackend};
    use super::*;
    use crate::keyring::files_ops::long_lived_filename;

    fn keyring_dir() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
                .expect("chmod 0700");
        }
        dir
    }

    /// Write `bytes` to `path` as a publication's temporary file would be: mode `0600` on Unix.
    fn plant(path: &std::path::Path, bytes: &[u8]) {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options
            .open(path)
            .and_then(|mut file| file.write_all(bytes))
            .expect("plant a file");
    }

    #[test]
    fn a_temporary_name_is_a_dot_a_leaf_and_sixteen_hex_digits() {
        assert_eq!(
            temp_leaf(".epoch-1.key.tmp-0123456789abcdef"),
            Some("epoch-1.key")
        );
        assert_eq!(
            temp_leaf(".state.json.tmp-deadbeef01234567"),
            Some("state.json")
        );
        // A published file, another hidden file, and suffixes of another shape.
        assert_eq!(temp_leaf("epoch-1.key"), None);
        assert_eq!(temp_leaf("epoch-1.key.tmp-0123456789abcdef"), None);
        assert_eq!(temp_leaf(".keep"), None);
        assert_eq!(temp_leaf(".tmp-0123456789abcdef"), None);
        assert_eq!(temp_leaf(".epoch-1.key.tmp-0123456789ABCDEF"), None);
        assert_eq!(temp_leaf(".epoch-1.key.tmp-0123"), None);
        // What a publication really writes, so a change to that name cannot pass the sweep by.
        let written = super::super::dir::temp_name("epoch-1.key").expect("a name");
        assert_eq!(temp_leaf(&written), Some("epoch-1.key"));
    }

    #[test]
    fn each_directory_takes_only_the_leaves_the_keyring_publishes_there() {
        assert!(is_state_leaf("state.json"));
        assert!(!is_state_leaf("backup"));
        assert!(is_epoch_leaf("epoch-12.key"));
        assert!(!is_epoch_leaf("epoch-.key"));
        assert!(!is_epoch_leaf("epoch-1x.key"));
        assert!(!is_epoch_leaf("state.json"));
        assert!(is_long_lived_leaf(
            &long_lived_filename("host:approval").expect("leaf")
        ));
        assert!(!is_long_lived_leaf("epoch-1.key"));
        assert!(!is_long_lived_leaf("state.json"));
    }

    /// A publication killed after it wrote its temporary file leaves it in the root, in
    /// `long_lived/` or in an epoch directory. The next open removes each, and leaves the
    /// published keys, their bytes and every other file as they were.
    #[test]
    fn opening_removes_the_temporary_files_of_an_interrupted_publication() {
        let dir = keyring_dir();
        let keyring = FilesKeyring::open(dir.path()).expect("open");
        let host = keyring
            .get_or_create_long_lived("host:approval")
            .expect("a long-lived key");
        let epoch = keyring
            .ensure_epoch_key("pg", "us_space", 1, 1)
            .expect("an epoch key");
        drop(keyring);

        let long_lived = dir.path().join("long_lived");
        let epoch_dir = dir.path().join("epochs").join("pg").join("us_space");
        let host_leaf = long_lived_filename("host:approval").expect("leaf");
        // Killed before the link: a key that was never published.
        let unpublished = epoch_dir.join(".epoch-2.key.tmp-0123456789abcdef");
        plant(&unpublished, &[0x55; KEY_BYTES]);
        // Killed between the link and the unlink: a second name of the published key.
        let linked = long_lived.join(format!(".{host_leaf}.tmp-fedcba9876543210"));
        std::fs::hard_link(long_lived.join(&host_leaf), &linked).expect("link");
        let state = dir.path().join(".state.json.tmp-00112233445566ff");
        plant(&state, b"{}");
        // Not what the keyring publishes in that directory: each is left alone.
        let kept = [
            dir.path().join(".backup.tmp-0123456789abcdef"),
            dir.path().join(".epoch-2.key.tmp-0123456789abcdef"),
            long_lived.join(".keep"),
            long_lived.join(".state.json.tmp-0123456789abcdef"),
            epoch_dir.join(format!(".{host_leaf}.tmp-0123456789abcdef")),
        ];
        for path in &kept {
            plant(path, b"keep");
        }

        let keyring = FilesKeyring::open(dir.path()).expect("open again");
        assert!(!unpublished.exists(), "the unpublished key must be removed");
        assert!(!linked.exists(), "the second name must be removed");
        assert!(
            !state.exists(),
            "the state file's temporary must be removed"
        );
        for path in &kept {
            assert_eq!(
                std::fs::read(path).expect("read"),
                b"keep",
                "{} must be left",
                path.display()
            );
        }
        // The published keys still hold their bytes: the linked name was not overwritten.
        assert_eq!(
            *keyring
                .load_long_lived("host:approval")
                .expect("load")
                .expect("the key"),
            *host
        );
        assert_eq!(
            keyring
                .ensure_epoch_key("pg", "us_space", 1, 1)
                .expect("the epoch key")
                .as_bytes(),
            epoch.as_bytes()
        );
    }

    /// An unpublished key has no other name, so its bytes are overwritten before it is unlinked.
    #[cfg(unix)]
    #[test]
    fn an_unpublished_key_is_overwritten_before_it_is_unlinked() {
        let dir = keyring_dir();
        let root = DirHandle::open_or_create_root(dir.path()).expect("root");
        let name = ".state.json.tmp-0123456789abcdef";
        plant(&dir.path().join(name), &[0x55; KEY_BYTES]);
        // A second handle on the same file sees what the sweep wrote before the name went.
        let held = File::open(dir.path().join(name)).expect("open");
        assert_eq!(
            sweep_stale_temps(&root),
            Swept {
                removed: 1,
                failed: 0
            }
        );
        assert!(!dir.path().join(name).exists());
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut &held, &mut bytes).expect("read");
        assert_eq!(bytes, vec![0u8; KEY_BYTES]);
    }

    /// A FIFO or a symbolic link under a temporary name is not the keyring's: the sweep neither
    /// opens nor removes it, so it cannot wait on one while it holds the keyring lock.
    #[cfg(unix)]
    #[test]
    fn a_name_that_is_not_a_regular_file_is_left_and_never_opened() {
        let dir = keyring_dir();
        let root = DirHandle::open_or_create_root(dir.path()).expect("root");
        let fifo = dir.path().join(".state.json.tmp-0123456789abcdef");
        let made = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("run mkfifo");
        assert!(made.success(), "mkfifo must make the FIFO");
        let target = dir.path().join("target");
        plant(&target, b"keep");
        let link = dir.path().join(".state.json.tmp-fedcba9876543210");
        std::os::unix::fs::symlink(&target, &link).expect("a link");

        // With no reader, opening the FIFO to write would never return.
        assert_eq!(sweep_stale_temps(&root), Swept::default());
        assert!(fifo.exists());
        assert!(link.is_symlink());
        assert_eq!(std::fs::read(&target).expect("read"), b"keep");
    }

    /// A directory the sweep cannot change is counted and left, and the keyring still opens.
    #[cfg(unix)]
    #[test]
    fn a_temporary_file_that_cannot_be_removed_is_counted_and_the_keyring_opens() {
        use std::os::unix::fs::PermissionsExt;
        let dir = keyring_dir();
        let keyring = FilesKeyring::open(dir.path()).expect("open");
        keyring
            .get_or_create_long_lived("host:approval")
            .expect("a long-lived key");
        drop(keyring);
        let long_lived = dir.path().join("long_lived");
        let host_leaf = long_lived_filename("host:approval").expect("leaf");
        let stale = long_lived.join(format!(".{host_leaf}.tmp-0123456789abcdef"));
        plant(&stale, &[0x55; KEY_BYTES]);
        std::fs::set_permissions(&long_lived, std::fs::Permissions::from_mode(0o500))
            .expect("read-only directory");
        // Root ignores directory permissions, so only an unprivileged run can show the failure.
        let refused = std::fs::File::create(long_lived.join("probe")).is_err();

        let root = DirHandle::open_or_create_root(dir.path()).expect("root");
        let swept = sweep_stale_temps(&root);
        FilesKeyring::open(dir.path()).expect("the keyring still opens");
        std::fs::set_permissions(&long_lived, std::fs::Permissions::from_mode(0o700))
            .expect("restore");
        if refused {
            assert_eq!(
                swept,
                Swept {
                    removed: 0,
                    failed: 1
                }
            );
            assert!(stale.exists());
        }
    }
}
