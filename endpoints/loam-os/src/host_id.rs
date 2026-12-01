//! The workspace's own id, the value of [`HOST_LABEL`](crate::runtime::HOST_LABEL) on everything
//! its host makes: `h-` and 16 hexadecimal digits, made once and kept in
//! `state/loamos/host-id`, so it outlives the process and a second workspace on the same runtime
//! has an id of its own.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// Where the id is kept, under the workspace's state directory.
pub fn path_in(state: &Path) -> PathBuf {
    state.join("loamos").join("host-id")
}

/// Whether `id` is one this host makes: `h-` and 16 lowercase hexadecimal digits.
pub fn is_host_id(id: &str) -> bool {
    id.strip_prefix("h-").is_some_and(|hex| {
        hex.len() == 16
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// A new id from the operating system's random source (std's `RandomState` keys are drawn from
/// it), mixed with the time and the process.
fn draw() -> String {
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |at| at.as_nanos()),
    );
    hasher.write_u32(std::process::id());
    format!("h-{:016x}", hasher.finish())
}

/// The workspace's id in `state`, made and kept there the first time. Two processes that make
/// it at once keep the first one written.
///
/// # Errors
/// A message when it cannot be read or written, or what is kept is not an id.
pub fn read_or_make(state: &Path) -> Result<String, String> {
    let path = path_in(state);
    let read = |path: &Path| -> Result<String, String> {
        let text = std::fs::read_to_string(path)
            .map_err(|error| format!("{} cannot be read: {error}", path.display()))?;
        let id = text.trim();
        if is_host_id(id) {
            Ok(id.to_owned())
        } else {
            Err(format!(
                "{} does not hold a workspace id (`h-` and 16 hexadecimal digits)",
                path.display()
            ))
        }
    };
    match std::fs::symlink_metadata(&path) {
        Ok(_) => return read(&path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("{} cannot be read: {error}", path.display())),
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|error| format!("{} cannot be made: {error}", dir.display()))?;
    }
    // Written whole to a file of its own, then linked into place, which fails when the id exists:
    // no reader ever sees it empty or half written, and of two at once the first one stands.
    let id = draw();
    let temporary =
        path.with_file_name(format!(".host-id.{}.{}.tmp", std::process::id(), &id[2..]));
    let written = (|| -> io::Result<()> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(format!("{id}\n").as_bytes())?;
        file.sync_all()?;
        drop(file);
        std::fs::hard_link(&temporary, &path)
    })();
    let _ = std::fs::remove_file(&temporary);
    match written {
        Ok(()) => Ok(id),
        // Another process made it first: its id is the workspace's.
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => read(&path),
        Err(error) => Err(format!("{} cannot be written: {error}", path.display())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_id_is_made_once_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        let first = read_or_make(dir.path()).unwrap();
        assert!(is_host_id(&first), "{first}");
        assert_eq!(read_or_make(dir.path()).unwrap(), first);
        let other = tempfile::tempdir().unwrap();
        assert_ne!(read_or_make(other.path()).unwrap(), first);
        std::fs::write(path_in(dir.path()), "not an id\n").unwrap();
        assert!(
            read_or_make(dir.path())
                .unwrap_err()
                .contains("workspace id")
        );
        assert!(!is_host_id("h-0123456789ABCDEF"));
        assert!(!is_host_id("h-0123"));
    }
}
