//! What `workspace-migrate` and `plugin-manifest-upgrade` share (the phase 7 specification,
//! sections 1.4 and 1.7): a retired version reads as the current one with no change of meaning
//! (save that version 9 checks a manifest version 1 to 3 pipeline's exposure at seal), so each
//! rewrites the one top-level version line in place, keeping every other byte, checks that
//! the rewrite changed that key alone, and replaces the file by a rename.

use std::fs;
use std::path::Path;

use toml::Table;

/// `text` with the top-level integer key `key` changed from `from` to `to`, every other byte as
/// it was; `None` when the key is not one plain `key = <from>` line before the first table, in
/// which case the caller refuses rather than guess.
pub(crate) fn with_version(text: &str, key: &str, from: u32, to: u32) -> Option<String> {
    let spellings = [key.to_owned(), format!("\"{key}\""), format!("'{key}'")];
    let mut found = None;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with('[') {
            break;
        }
        let rest = spellings
            .iter()
            .find_map(|spelling| trimmed.strip_prefix(spelling));
        if let Some(rest) = rest {
            let after_key = rest.trim_start();
            if let Some(value) = after_key.strip_prefix('=') {
                let value = value.trim_start();
                let digits = value.bytes().take_while(u8::is_ascii_digit).count();
                let tail = value[digits..].trim_start();
                let ends = tail.is_empty() || tail.starts_with('#');
                if digits > 0 && ends && value[..digits].parse::<u32>().ok() == Some(from) {
                    if found.is_some() {
                        return None;
                    }
                    let start = offset + (line.len() - value.len());
                    found = Some((start, digits));
                }
            }
        }
        offset += line.len();
    }
    let (start, len) = found?;
    Some(format!("{}{to}{}", &text[..start], &text[start + len..]))
}

/// Whether `new` parses to `old` with `key` set to `to`: the rewrite changed that key alone.
pub(crate) fn changes_only(old: &str, new: &str, key: &str, to: u32) -> bool {
    let (Ok(mut old), Ok(new)) = (old.parse::<Table>(), new.parse::<Table>()) else {
        return false;
    };
    old.insert(key.to_owned(), toml::Value::Integer(i64::from(to)));
    old == new
}

/// Write `text` over `path` by a rename from the hidden sibling `.<name>.<suffix>`, keeping its
/// permissions. The sibling is made new (never an existing file or link followed) and readable by
/// this user alone until it takes `path`'s permissions; only a sibling this call made is removed.
pub(crate) fn replace_file(path: &Path, text: &str, suffix: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temp = path.with_file_name(format!(".{name}.{suffix}"));
    let permissions = fs::metadata(path)?.permissions();
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temp).map_err(|error| {
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return error;
        }
        std::io::Error::new(
            error.kind(),
            format!(
                "{} is left from an interrupted run; remove it when no other run is in progress, then run the command again",
                temp.display()
            ),
        )
    })?;
    let write = || -> std::io::Result<()> {
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        file.set_permissions(permissions)?;
        fs::rename(&temp, path)
    };
    write().inspect_err(|_| {
        let _ = fs::remove_file(&temp);
    })
}

#[cfg(test)]
mod tests {
    use super::{changes_only, with_version};

    #[test]
    fn the_version_line_alone_changes() {
        let text =
            "# Team workspace\nconfig_version = 4 # the old one\nname = \"x\"\n\n[spaces.main]\n";
        let new = with_version(text, "config_version", 4, 10).unwrap();
        assert_eq!(
            new,
            "# Team workspace\nconfig_version = 10 # the old one\nname = \"x\"\n\n[spaces.main]\n"
        );
        assert!(changes_only(text, &new, "config_version", 10));
        let quoted = "\"config_version\"=7\r\n[a]\n";
        assert_eq!(
            with_version(quoted, "config_version", 7, 10).unwrap(),
            "\"config_version\"=10\r\n[a]\n"
        );
    }

    #[test]
    fn anything_but_one_plain_line_is_refused() {
        // After a table header the key is not the top-level one.
        assert_eq!(
            with_version("[x]\nconfig_version = 4\n", "config_version", 4, 10),
            None
        );
        // Not the version declared.
        assert_eq!(
            with_version("config_version = 5\n", "config_version", 4, 10),
            None
        );
        // A prefix of another key, or a value that is not one integer.
        assert_eq!(
            with_version("config_version_x = 4\n", "config_version", 4, 10),
            None
        );
        assert_eq!(
            with_version("config_version = 4.0\n", "config_version", 4, 10),
            None
        );
        assert_eq!(
            with_version(
                "config_version = 4\nconfig_version = 4\n",
                "config_version",
                4,
                10
            ),
            None
        );
        assert!(!changes_only(
            "a = 1\nconfig_version = 4\n",
            "a = 2\nconfig_version = 10\n",
            "config_version",
            10
        ));
    }
}
